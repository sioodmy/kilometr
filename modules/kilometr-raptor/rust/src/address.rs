use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::{OnceLock, RwLock};

use crate::search::{
    damerau_levenshtein_bytes, damerau_levenshtein_chars, distance_meters, expand_token_synonyms,
    normalize_polish, stop_penalty,
};

const MASK_OTHER_BIT: u64 = 1u64 << 63;

fn word_mask(text: &str) -> u64 {
    let mut mask = 0u64;
    for b in text.bytes() {
        match b {
            b'a'..=b'z' => mask |= 1u64 << (b - b'a'),
            b'0'..=b'9' => mask |= 1u64 << (26 + (b - b'0')),
            _ => mask |= MASK_OTHER_BIT,
        }
    }
    mask
}

/// Kwadrat przybliżonej odległości w stopniach (z korektą cos(lat)) do porównań w obrębie ulicy.
#[inline]
fn approx_dist_sq(lat1: f64, lon1: f64, cos_lat: f64, lat2: f64, lon2: f64) -> f64 {
    let dy = lat2 - lat1;
    let dx = (lon2 - lon1) * cos_lat;
    dx * dx + dy * dy
}

#[derive(Default)]
struct AddressCatalog {
    streets: Vec<Street>,
    street_ids: HashMap<String, Vec<usize>>,
    last_street: Option<usize>,
    words: Vec<Word>,
}

struct Street {
    id: String,
    name: String,
    locality: String,
    addresses: Vec<Address>,
    /// Indeks najlepszego adresu bez GPS (liczony raz w `finish`).
    best_address_idx: usize,
}

struct Address {
    id: String,
    house: String,
    norm_house: String,
    lat: f64,
    lon: f64,
    /** Dystans do najbliższego przystanku GTFS w metrach; u32::MAX = brak danych. */
    stop_m: u32,
    /** Suma odjazdów przystanków w promieniu spacerowym; tie-break rankingu. */
    stop_w: u32,
}

struct Word {
    text: String,
    char_len: u16,
    mask: u64,
    streets: Vec<usize>,
}

struct Hit<'a> {
    address: &'a Address,
    street: &'a Street,
    with_house: bool,
    score: i32,
    distance: Option<i32>,
}

impl Hit<'_> {
    fn compare(&self, other: &Self) -> Ordering {
        other
            .score
            .cmp(&self.score)
            .then_with(|| self.distance.cmp(&other.distance))
            // Remis (zwłaszcza bez GPS): częściej obsługiwana okolica wygrywa
            // z alfabetem po nazwie miejscowości.
            .then_with(|| other.address.stop_w.cmp(&self.address.stop_w))
            .then_with(|| self.street.name.cmp(&other.street.name))
            .then_with(|| self.street.locality.cmp(&other.street.locality))
            .then_with(|| self.address.id.cmp(&other.address.id))
    }
}

fn insert_hit<'a>(hits: &mut Vec<Hit<'a>>, hit: Hit<'a>, limit: usize) {
    let index = hits
        .binary_search_by(|other| other.compare(&hit))
        .unwrap_or_else(|i| i);
    if index < limit {
        hits.insert(index, hit);
        hits.truncate(limit);
    }
}

fn tokens(text: &str) -> Vec<&str> {
    text.split(|c: char| !c.is_alphanumeric() && c != '/')
        .filter(|word| !word.is_empty() && !matches!(*word, "ul" | "ulica"))
        .collect()
}

fn normalize_house(text: &str) -> String {
    normalize_polish(text)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

impl AddressCatalog {
    fn append(
        &mut self,
        id: &str,
        name: &str,
        house: &str,
        locality: &str,
        lat: f64,
        lon: f64,
        stop_m: u32,
        stop_w: u32,
    ) {
        if name.trim().is_empty()
            || house.trim().is_empty()
            || !lat.is_finite()
            || !lon.is_finite()
            || lat.abs() > 90.0
            || lon.abs() > 180.0
        {
            return;
        }
        let idx = if let Some(last) = self.last_street {
            let street = &self.streets[last];
            if street.name == name && street.locality == locality {
                last
            } else {
                self.resolve_street(id, name, locality)
            }
        } else {
            self.resolve_street(id, name, locality)
        };
        self.last_street = Some(idx);
        self.streets[idx].addresses.push(Address {
            id: id.to_owned(),
            house: house.to_owned(),
            norm_house: normalize_house(house),
            lat,
            lon,
            stop_m,
            stop_w,
        });
    }

    fn resolve_street(&mut self, id: &str, name: &str, locality: &str) -> usize {
        if let Some(indices) = self.street_ids.get(name) {
            for &idx in indices {
                if self.streets[idx].locality == locality {
                    return idx;
                }
            }
        }
        let next = self.streets.len();
        self.streets.push(Street {
            id: id.to_owned(),
            name: name.to_owned(),
            locality: locality.to_owned(),
            addresses: Vec::new(),
            best_address_idx: 0,
        });
        if let Some(indices) = self.street_ids.get_mut(name) {
            indices.push(next);
        } else {
            self.street_ids.insert(name.to_owned(), vec![next]);
        }
        next
    }

    fn finish(&mut self) {
        let mut postings: HashMap<String, Vec<usize>> = HashMap::new();
        for (idx, street) in self.streets.iter_mut().enumerate() {
            street
                .addresses
                .sort_unstable_by(|a, b| a.norm_house.cmp(&b.norm_house));
            let mut best_idx = 0usize;
            for (addr_idx, addr) in street.addresses.iter().enumerate().skip(1) {
                let best = &street.addresses[best_idx];
                let ord = stop_penalty(addr.stop_m)
                    .cmp(&stop_penalty(best.stop_m))
                    .then_with(|| best.stop_w.cmp(&addr.stop_w))
                    .then_with(|| addr.id.cmp(&best.id));
                if ord.is_lt() {
                    best_idx = addr_idx;
                }
            }
            street.best_address_idx = best_idx;
            let text = normalize_polish(&format!("{} {}", street.name, street.locality));
            let unique: HashSet<&str> = tokens(&text).into_iter().collect();
            for word in unique {
                postings.entry(word.to_owned()).or_default().push(idx);
            }
        }
        self.words = postings
            .into_iter()
            .map(|(text, streets)| {
                let char_len = text.chars().count().min(u16::MAX as usize) as u16;
                let mask = word_mask(&text);
                Word {
                    text,
                    char_len,
                    mask,
                    streets,
                }
            })
            .collect();
        self.words.sort_unstable_by(|a, b| a.text.cmp(&b.text));
        self.street_ids.clear();
        self.street_ids.shrink_to_fit();
        self.last_street = None;
    }

    fn estimate_token_streets(&self, token: &str) -> usize {
        let mut total = 0usize;
        for variant in expand_token_synonyms(token) {
            let numeric = variant.chars().any(|c| c.is_ascii_digit());
            let start = self
                .words
                .partition_point(|word| word.text.as_str() < variant);
            for word in self.words[start..]
                .iter()
                .take_while(|word| word.text.starts_with(variant))
            {
                if numeric && word.text != variant {
                    break;
                }
                total = total.saturating_add(word.streets.len());
                if total >= 2000 {
                    return total;
                }
            }
        }
        total
    }

    fn record(
        current: &mut HashMap<usize, i32>,
        previous: Option<&HashMap<usize, i32>>,
        idx: usize,
        score: i32,
    ) {
        if previous.is_none_or(|previous| previous.contains_key(&idx)) {
            current
                .entry(idx)
                .and_modify(|best| *best = (*best).max(score))
                .or_insert(score);
        }
    }

    // Prefiksy znajdujemy binarnie w słowniku. Literówki skanują słownik tylko
    // w trybie fuzzy, czyli po jawnym braku trafień (patrz `search`).
    fn match_streets(&self, query: &[&str], fuzzy: bool) -> HashMap<usize, i32> {
        let mut matches: Option<HashMap<usize, i32>> = None;
        let mut ordered = query.to_vec();
        if ordered.len() > 1 {
            // Sortowanie po liczbie ulic zmniejsza mapę przy zapytaniach typu "katowice korfantego".
            ordered.sort_by_key(|token| {
                let non_numeric = !token.chars().any(|c| c.is_ascii_digit());
                let est = if fuzzy {
                    0
                } else {
                    self.estimate_token_streets(token)
                };
                (non_numeric, est)
            });
        }
        let mut q_chars = Vec::new();
        let mut word_chars = Vec::new();
        for token in ordered {
            let mut current: HashMap<usize, i32> = HashMap::new();
            let previous = matches.as_ref();
            for variant in expand_token_synonyms(token) {
                let numeric = variant.chars().any(|c| c.is_ascii_digit());
                let start = self
                    .words
                    .partition_point(|word| word.text.as_str() < variant);
                for word in self.words[start..]
                    .iter()
                    .take_while(|word| word.text.starts_with(variant))
                {
                    let score = if word.text == variant {
                        100
                    } else if !numeric {
                        90
                    } else {
                        break;
                    };
                    for &idx in &word.streets {
                        Self::record(&mut current, previous, idx, score);
                    }
                }
                if fuzzy && !numeric && variant.chars().count() >= 4 {
                    let q_len = variant.chars().count();
                    let q_mask = word_mask(variant);
                    let q_is_ascii = (q_mask & MASK_OTHER_BIT) == 0;
                    let max_edits = if q_len >= 7 { 2 } else { 1 };
                    if !q_is_ascii {
                        q_chars.clear();
                        q_chars.extend(variant.chars());
                    }
                    for word in &self.words {
                        if (word.char_len as usize).abs_diff(q_len) > max_edits {
                            continue;
                        }
                        let w_is_ascii = (word.mask & MASK_OTHER_BIT) == 0;
                        if q_is_ascii && w_is_ascii {
                            // Każda edycja zmienia maks. 1 bit w każdym kierunku (zero false negatives).
                            if (q_mask & !word.mask).count_ones() as usize > max_edits
                                || (word.mask & !q_mask).count_ones() as usize > max_edits
                            {
                                continue;
                            }
                        }
                        let distance = if q_is_ascii && w_is_ascii {
                            damerau_levenshtein_bytes(variant.as_bytes(), word.text.as_bytes())
                        } else {
                            if q_is_ascii {
                                q_chars.clear();
                                q_chars.extend(variant.chars());
                            }
                            word_chars.clear();
                            word_chars.extend(word.text.chars());
                            damerau_levenshtein_chars(&q_chars, &word_chars)
                        };
                        if distance as usize > max_edits {
                            continue;
                        }
                        let score = 84 - distance as i32 * 10;
                        for &idx in &word.streets {
                            Self::record(&mut current, previous, idx, score);
                        }
                    }
                }
            }
            if let Some(previous) = matches {
                for (idx, score) in &mut current {
                    *score = (*score).min(previous[idx]);
                }
            }
            if current.is_empty() {
                return current;
            }
            matches = Some(current);
        }
        matches.unwrap_or_default()
    }

    fn search_matches(
        &self,
        query_tokens: &[&str],
        position: Option<(f64, f64)>,
        limit: usize,
        fuzzy: bool,
    ) -> Vec<Hit<'_>> {
        let mut matches = self.match_streets(query_tokens, fuzzy);
        let mut house = None;
        if matches.is_empty() {
            for (index, token) in query_tokens.iter().enumerate().rev() {
                if !token.starts_with(|c: char| c.is_ascii_digit()) {
                    continue;
                }
                let remaining: Vec<&str> = query_tokens
                    .iter()
                    .enumerate()
                    .filter_map(|(i, token)| (i != index).then_some(*token))
                    .collect();
                if remaining.is_empty() {
                    continue;
                }
                let candidates = self.match_streets(&remaining, fuzzy);
                if !candidates.is_empty() {
                    matches = candidates;
                    house = Some(normalize_house(token));
                    break;
                }
            }
        }
        let mut hits: Vec<Hit<'_>> = Vec::with_capacity(limit);
        let cos_lat = position.map(|(lat, _)| lat.to_radians().cos());
        for (idx, score) in matches {
            let street = &self.streets[idx];
            if house.is_none() {
                // stop_penalty >= 0, więc ulica z gorszym score bazowym nie wejdzie do top-limit.
                if hits.len() == limit && score < hits[limit - 1].score {
                    continue;
                }
                let chosen = match (position, cos_lat) {
                    (None, _) => {
                        let address = &street.addresses[street.best_address_idx];
                        Hit {
                            address,
                            street,
                            with_house: false,
                            score: score - stop_penalty(address.stop_m),
                            distance: None,
                        }
                    }
                    (Some((lat, lon)), Some(c_lat)) => {
                        let mut best_addr = &street.addresses[0];
                        let mut best_score = score - stop_penalty(best_addr.stop_m);
                        let mut best_approx = approx_dist_sq(lat, lon, c_lat, best_addr.lat, best_addr.lon);
                        for address in &street.addresses[1..] {
                            let cand_score = score - stop_penalty(address.stop_m);
                            if cand_score < best_score {
                                continue;
                            }
                            let cand_approx = approx_dist_sq(lat, lon, c_lat, address.lat, address.lon);
                            if cand_score > best_score
                                || cand_approx < best_approx
                                || (cand_approx == best_approx
                                    && (best_addr.stop_w < address.stop_w
                                        || (best_addr.stop_w == address.stop_w
                                            && address.id < best_addr.id)))
                            {
                                best_addr = address;
                                best_score = cand_score;
                                best_approx = cand_approx;
                            }
                        }
                        Hit {
                            address: best_addr,
                            street,
                            with_house: false,
                            score: best_score,
                            distance: Some(
                                distance_meters(lat, lon, best_addr.lat, best_addr.lon).round()
                                    as i32,
                            ),
                        }
                    }
                    _ => continue,
                };
                insert_hit(&mut hits, chosen, limit);
                continue;
            }
            let start = house.as_ref().map_or(0, |house| {
                street
                    .addresses
                    .partition_point(|address| address.norm_house < *house)
            });
            for address in &street.addresses[start..] {
                let mut score = score;
                if let Some(house) = &house {
                    if !address.norm_house.starts_with(house) {
                        break;
                    }
                    let remainder = &address.norm_house[house.len()..];
                    if remainder.starts_with(|c: char| c.is_ascii_digit()) {
                        continue;
                    }
                    if !remainder.is_empty() {
                        score -= 5;
                    }
                }
                // Adres bez przystanku w zasięgu pieszym to ślepy zaułek
                // planera: wsie poza strefą spadają pod miasto.
                let score = score - stop_penalty(address.stop_m);
                let distance = position.map(|(lat, lon)| {
                    distance_meters(lat, lon, address.lat, address.lon).round() as i32
                });
                let hit = Hit {
                    address,
                    street,
                    with_house: true,
                    score,
                    distance,
                };
                insert_hit(&mut hits, hit, limit);
            }
        }
        hits
    }

    /// Dokładne trafienia liczy zawsze; fuzzy dopiero, gdy nic nie wyszło.
    fn search(
        &self,
        query: &str,
        position: Option<(f64, f64)>,
        limit: usize,
        fuzzy: bool,
    ) -> Vec<Hit<'_>> {
        let normalized = normalize_polish(query);
        if normalized.chars().count() < 2 || normalized.len() > 160 || limit == 0 {
            return Vec::new();
        }
        let query_tokens = tokens(&normalized);
        let exact = self.search_matches(&query_tokens, position, limit, false);
        if !exact.is_empty() || !fuzzy {
            return exact;
        }
        self.search_matches(&query_tokens, position, limit, true)
    }
}

// Współdzielony między wątkami: pozwala ładować i przeszukiwać adresy przez invokeRustAsync.
static CATALOG: OnceLock<RwLock<AddressCatalog>> = OnceLock::new();

fn address_catalog() -> &'static RwLock<AddressCatalog> {
    CATALOG.get_or_init(|| RwLock::new(AddressCatalog::default()))
}

struct Reader<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let bytes = self
            .bytes
            .get(self.offset..self.offset.checked_add(N)?)?
            .try_into()
            .ok()?;
        self.offset += N;
        Some(bytes)
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take()?))
    }
    fn f64(&mut self) -> Option<f64> {
        Some(f64::from_le_bytes(self.take()?))
    }
    fn string(&mut self) -> Option<&'a str> {
        let len = u16::from_le_bytes(self.take()?) as usize;
        let text = std::str::from_utf8(self.bytes.get(self.offset..self.offset.checked_add(len)?)?)
            .ok()?;
        self.offset += len;
        Some(text)
    }
}

fn write_string(out: &mut Vec<u8>, text: &str) {
    let len = text.len().min(u16::MAX as usize);
    out.extend_from_slice(&(len as u16).to_le_bytes());
    out.extend_from_slice(&text.as_bytes()[..len]);
}

/// Cmd 17: 0 czyści, 1 dokłada paczkę (id, ulica, numer, miejscowość, lat, lon,
/// stop_m), 2 buduje indeks słów, 3 szuka adresów (wynik niesie stop_m do rankingu).
pub fn handle_address_cmd(payload: &[u8]) -> Vec<u8> {
    fn handle(payload: &[u8]) -> Option<Vec<u8>> {
        let (&command, bytes) = payload.split_first()?;
        let mut reader = Reader { bytes, offset: 0 };
        let mut out = Vec::new();
        match command {
            0 => {
                if let Ok(mut catalog) = address_catalog().write() {
                    *catalog = AddressCatalog::default();
                } else {
                    return None;
                }
            }
            1 => {
                let count = reader.u32()?;
                let mut catalog = address_catalog().write().ok()?;
                for _ in 0..count {
                    catalog.append(
                        reader.string()?,
                        reader.string()?,
                        reader.string()?,
                        reader.string()?,
                        reader.f64()?,
                        reader.f64()?,
                        reader.u32()?,
                        reader.u32()?,
                    );
                }
            }
            2 => {
                address_catalog().write().ok()?.finish();
            }
            3 => {
                let query = reader.string()?;
                let has_position = reader.take::<1>()?[0] != 0;
                let lat = reader.f64()?;
                let lon = reader.f64()?;
                let limit = (reader.u32()? as usize).min(50);
                // Opcjonalny ogon: starsze wywołania wysyłają tylko tryb dokładny.
                let fuzzy = reader.take::<1>().is_some_and(|flag| flag[0] != 0);
                let position =
                    (has_position && lat.is_finite() && lon.is_finite()).then_some((lat, lon));
                let catalog = address_catalog().read().ok()?;
                let hits = catalog.search(query, position, limit, fuzzy);
                out.extend_from_slice(&(hits.len() as u32).to_le_bytes());
                for hit in hits {
                    let title = if hit.with_house {
                        format!("{} {}", hit.street.name, hit.address.house)
                    } else {
                        hit.street.name.clone()
                    };
                    let id = if hit.with_house {
                        &hit.address.id
                    } else {
                        &hit.street.id
                    };
                    write_string(
                        &mut out,
                        &format!(
                            "{}{}",
                            if hit.with_house {
                                "address-"
                            } else {
                                "street-"
                            },
                            id
                        ),
                    );
                    write_string(&mut out, &title);
                    write_string(&mut out, &hit.street.locality);
                    out.extend_from_slice(&hit.address.lat.to_le_bytes());
                    out.extend_from_slice(&hit.address.lon.to_le_bytes());
                    out.extend_from_slice(&hit.address.stop_m.to_le_bytes());
                }
                return Some(out);
            }
            _ => return None,
        }
        out.extend_from_slice(&1u32.to_le_bytes());
        Some(out)
    }
    handle(payload).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore]
    fn benchmark_city_catalog() {
        let mut catalog = catalog();
        let mut seed = 17u32;
        for street in 0..10_000 {
            let mut name = String::new();
            for _ in 0..12 {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                name.push((b'a' + ((seed >> 16) % 26) as u8) as char);
            }
            for house in 1..=10 {
                catalog.append(
                    &format!("{street}/{house}"),
                    &name,
                    &house.to_string(),
                    "Wrocław",
                    51.1 + street as f64 * 0.000001,
                    17.0,
                    300,
                    1000,
                );
            }
        }
        catalog.finish();
        for (query, fuzzy) in [
            ("gr", false),
            ("grun", false),
            ("grunwaldzka", false),
            ("grunwaldzka 12", false),
            ("grunwladzka 12", true),
            ("wroclaw", true),
            ("nieistniejaca 99", true),
        ] {
            let mut timings = Vec::new();
            for _ in 0..50 {
                let start = std::time::Instant::now();
                std::hint::black_box(catalog.search(query, Some((51.11, 17.04)), 16, fuzzy));
                timings.push(start.elapsed());
            }
            timings.sort();
            println!(
                "{query} (fuzzy {fuzzy}): p50 {:?}, p95 {:?}",
                timings[25], timings[47]
            );
        }
    }

    fn catalog() -> AddressCatalog {
        let mut catalog = AddressCatalog::default();
        for (id, street, house, city) in [
            ("node/1", "Grunwaldzka", "12", "Wrocław"),
            ("way/2", "Grunwaldzka", "12A", "Wrocław"),
            ("node/3", "Grunwaldzka", "120", "Wrocław"),
            ("node/4", "3 Maja", "7", "Katowice"),
            ("node/5", "Długa", "5", "Gdańsk"),
            ("node/6", "Długa", "5", "Gdynia"),
            ("node/7", "Grunwaldzka", "14/2", "Wrocław"),
        ] {
            catalog.append(id, street, house, city, 51.1, 17.0, 300, 1000);
        }
        catalog.finish();
        catalog
    }

    #[test]
    fn street_prefix_and_strict_house_number() {
        let catalog = catalog();
        for query in [
            "Grunwaldzka 12",
            "grun 12",
            "12 grunwaldzka",
            "ul. Grunwaldzka 12 Wroclaw",
        ] {
            let hits = catalog.search(query, None, 10, false);
            assert_eq!(hits.len(), 2, "{query}");
            assert_eq!(hits[0].address.house, "12");
            assert_eq!(hits[1].address.house, "12A");
        }
        assert!(catalog.search("grunwaldzka 13", None, 10, false).is_empty());
        assert!(catalog.search("grunwladzka 12", None, 10, false).is_empty());
        let limited = catalog.search("grun 12", None, 1, false);
        assert_eq!(limited.len(), 1);
        assert_eq!(limited[0].address.house, "12");
        assert_eq!(
            catalog.search("grunwaldzka 12a", None, 10, false)[0]
                .address
                .house,
            "12A"
        );
        assert_eq!(
            catalog.search("grunwaldzka 14/2", None, 10, false)[0]
                .address
                .house,
            "14/2"
        );
        assert_eq!(
            catalog.search("3 maja", None, 10, false)[0].street.name,
            "3 Maja"
        );
        assert_eq!(
            catalog.search("3 maja 7", None, 10, false)[0].address.house,
            "7"
        );
        assert_eq!(catalog.search("dluga 5 gdansk", None, 10, false).len(), 1);
        assert_eq!(catalog.search("dluga 5", None, 10, false).len(), 2);
        assert!(catalog.search("", None, 10, false).is_empty());
        assert!(catalog.search("grunwaldzka", None, 0, false).is_empty());
    }

    #[test]
    fn fuzzy_fallback_only_after_exact_miss() {
        let catalog = catalog();
        assert!(catalog.search("grunwladzka 12", None, 10, false).is_empty());
        let typo = catalog.search("grunwladzka 12", None, 10, true);
        assert_eq!(typo.len(), 2);
        assert_eq!(typo[0].address.house, "12");
        assert_eq!(typo[1].address.house, "12A");
        assert_eq!(
            catalog.search("grunwaldza", None, 10, true)[0].street.name,
            "Grunwaldzka"
        );
        assert_eq!(
            catalog.search("grunwaldza 12", None, 10, true)[0].address.house,
            "12"
        );
        // Numer domu nadal musi być dokładny.
        assert!(catalog.search("grunwaldzka 1x", None, 10, true).is_empty());
        // Krótkie zapytania nie fuzzy'ują.
        assert!(catalog.search("gri", None, 10, true).is_empty());
    }

    #[test]
    fn malformed_commands_do_not_panic() {
        for payload in [&[][..], &[1], &[1, 255, 255, 255, 255], &[3, 4, 0, b'x']] {
            assert!(handle_address_cmd(payload).is_empty());
        }
    }

    #[test]
    fn address_far_from_transit_ranks_below_served() {
        let mut catalog = AddressCatalog::default();
        catalog.append("node/10", "Przykładowa", "1", "Wrocław", 51.1, 17.0, 300, 1000);
        catalog.append("node/11", "Przykładowa", "1", "Radomierzyce", 51.05, 17.05, 9000, 0);
        catalog.finish();
        let hits = catalog.search("przykładowa 1", None, 10, false);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].street.locality, "Wrocław");
        assert_eq!(hits[1].street.locality, "Radomierzyce");
        // Pozycja usera nie przeważa kary: wieś to ślepy zaułek planera.
        let near_village = catalog.search("przykładowa 1", Some((51.05, 17.05)), 10, false);
        assert_eq!(near_village[0].street.locality, "Wrocław");

        // Brak danych o przystankach (u32::MAX) = stare bazy: kara wyłączona,
        // kolejność wraca do dystansu od usera.
        let mut legacy = AddressCatalog::default();
        legacy.append("node/10", "Przykładowa", "1", "Wrocław", 51.1, 17.0, u32::MAX, 0);
        legacy.append("node/11", "Przykładowa", "1", "Radomierzyce", 51.05, 17.05, u32::MAX, 0);
        legacy.finish();
        let hits = legacy.search("przykładowa 1", Some((51.05, 17.05)), 10, false);
        assert_eq!(hits[0].street.locality, "Radomierzyce");
    }

    #[test]
    fn equal_hits_tiebreak_by_stop_connections() {
        let mut catalog = AddressCatalog::default();
        catalog.append("node/20", "Przykładowa", "1", "Krzyki", 51.15, 17.0, 300, 200);
        catalog.append("node/21", "Przykładowa", "1", "Wrocław", 51.1, 17.0, 300, 5000);
        catalog.finish();
        // Remis score i dystansu (bez GPS): więcej połączeń w okolicy wygrywa
        // z alfabetyczną kolejnością miejscowości (Krzyki < Wrocław).
        let hits = catalog.search("przykładowa 1", None, 10, false);
        assert_eq!(hits[0].street.locality, "Wrocław");
        assert_eq!(hits[1].street.locality, "Krzyki");
    }
}
