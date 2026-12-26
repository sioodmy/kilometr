import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TransitDelayVoiceMonitor } from '../src/services/bikeNavigation/delayVoiceMonitor';

describe('TransitDelayVoiceMonitor (głosowe komunikaty o opóźnieniu bez spamu)', () => {
  it('ogłasza istotne opóźnienie po ustabilizowaniu próbki i filtruje drobne wahania', () => {
    const baseMs = 1_700_000_000_000;
    const monitor = new TransitDelayVoiceMonitor({
      line: 'M2',
      mode: 'bus',
      plannedDepartureMs: baseMs + 6 * 60_000,
    });

    // Zanim padnie pierwszy komunikat nawigacji, nic nie mówi.
    assert.equal(
      monitor.update({ delayMin: 5, remainingTravelSec: 240, nowMs: baseMs, hasInitialCueSpoken: false }),
      null,
    );

    // Pierwsza próbka rozpoczyna okno stabilizacji (12 s), nie spamuje natychmiast.
    assert.equal(
      monitor.update({ delayMin: 5, remainingTravelSec: 240, nowMs: baseMs + 1000, hasInitialCueSpoken: true }),
      null,
    );

    // Po 13 s utrzymania opóźnienia 5 min daje naturalny komunikat.
    const first = monitor.update({ delayMin: 5, remainingTravelSec: 240, nowMs: baseMs + 14_000, hasInitialCueSpoken: true });
    assert.ok(first);
    assert.match(first.text, /Twój autobus M2 ma teraz 5 minut opóźnienia/);
    assert.equal(first.urgent, false);

    // Drobna zmiana o 1 min (5 -> 6 -> 5 -> 6) nie wywołuje spamu.
    assert.equal(
      monitor.update({ delayMin: 6, remainingTravelSec: 200, nowMs: baseMs + 130_000, hasInitialCueSpoken: true }),
      null,
    );
    assert.equal(
      monitor.update({ delayMin: 6, remainingTravelSec: 180, nowMs: baseMs + 150_000, hasInitialCueSpoken: true }),
      null,
    );

    // Wzrost o 2 min przed upływem cooldownu (95 s) zostaje wstrzymany.
    assert.equal(
      monitor.update({ delayMin: 7, remainingTravelSec: 160, nowMs: baseMs + 60_000, hasInitialCueSpoken: true }),
      null,
    );

    // Po upływie cooldownu (95 s) i ustabilizowaniu próbek ogłasza nowe opóźnienie.
    assert.equal(
      monitor.update({ delayMin: 8, remainingTravelSec: 160, nowMs: baseMs + 120_000, hasInitialCueSpoken: true }),
      null,
    );
    const second = monitor.update({ delayMin: 8, remainingTravelSec: 150, nowMs: baseMs + 135_000, hasInitialCueSpoken: true });
    assert.ok(second);
    assert.match(second.text, /8 minut opóźnienia/);
  });

  it('ostrzega pilnie gdy tramwaj nadrobi opóźnienie i pasażer ma mało czasu', () => {
    const baseMs = 1_700_000_000_000;
    const monitor = new TransitDelayVoiceMonitor({
      line: '4',
      mode: 'tram',
      plannedDepartureMs: baseMs + 4 * 60_000,
      initialDelayMin: 6,
    });

    // Początkowe opóźnienie jest ogłaszane raz po starcie nawigacji.
    const init = monitor.update({ delayMin: 6, remainingTravelSec: 240, nowMs: baseMs + 5_000, hasInitialCueSpoken: true });
    assert.ok(init);
    assert.match(init.text, /Twój tramwaj 4 ma teraz 6 minut opóźnienia/);

    // Po 50 s (skrócony pilny cooldown 45 s!) tramwaj nadrabia do 0 min, a marsz trwa jeszcze 3.5 min.
    assert.equal(
      monitor.update({ delayMin: 0, remainingTravelSec: 210, nowMs: baseMs + 55_000, hasInitialCueSpoken: true }),
      null,
    );
    const back = monitor.update({ delayMin: 0, remainingTravelSec: 200, nowMs: baseMs + 68_000, hasInitialCueSpoken: true });
    assert.ok(back);
    assert.equal(back.urgent, true);
    assert.match(back.text, /tramwaj 4 nadrobił opóźnienie/i);
  });
});
