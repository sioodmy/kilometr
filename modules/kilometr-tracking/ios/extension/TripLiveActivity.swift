internal import ActivityKit
import SwiftUI
import WidgetKit

private let tripAccent = Color(red: 0.36, green: 0.86, blue: 0.75)
private let walkNavAccent = Color(red: 0.063, green: 0.725, blue: 0.506)
private let bikeNavAccent = Color(red: 0.961, green: 0.769, blue: 0.0)

private func isNavGuidanceActive(_ context: ActivityViewContext<TripAttributes>) -> Bool {
  !context.isStale && context.state.phase != "arrived" && context.state.navManeuver != nil
}

private func navAccentColor(_ state: TripAttributes.ContentState) -> Color {
  state.navMode == "bike" ? bikeNavAccent : walkNavAccent
}

private struct NavManeuverBadge: View {
  let maneuver: String
  let mode: String
  var size: CGFloat = 44

  var body: some View {
    let accent = mode == "bike" ? bikeNavAccent : walkNavAccent
    let fg: Color = mode == "bike" ? Color(red: 0.06, green: 0.08, blue: 0.07) : .white
    ZStack {
      RoundedRectangle(cornerRadius: size * 0.28, style: .continuous).fill(accent)
      Image(systemName: maneuverSymbol(maneuver, mode: mode))
        .font(.system(size: size * 0.5, weight: .bold))
        .foregroundStyle(fg)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

private struct NavTurnSummary: View {
  let context: ActivityViewContext<TripAttributes>
  var island = false
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    let state = context.state
    let mode = state.navMode ?? "walk"
    let maneuver = state.navManeuver ?? "straight"
    let accent = navAccentColor(state)
    VStack(alignment: .leading, spacing: island ? 8 : 10) {
      HStack(alignment: .center, spacing: 12) {
        if !island {
          NavManeuverBadge(maneuver: maneuver, mode: mode, size: 46)
        }
        VStack(alignment: .leading, spacing: 3) {
          if !island, let dist = state.navDistance, !dist.isEmpty {
            Text(dist)
              .font(.title2.weight(.bold))
              .monospacedDigit()
              .foregroundStyle(accent)
              .lineLimit(1)
          }
          Text(state.navInstruction ?? state.targetName ?? state.title)
            .font(island ? .headline.weight(.bold) : .subheadline.weight(.semibold))
            .lineLimit(2)
          if !typeSize.isAccessibilitySize, let hint = state.navHint, !hint.isEmpty {
            Text(hint)
              .font(.caption)
              .foregroundStyle(.secondary)
              .lineLimit(1)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if !island {
          VStack(alignment: .trailing, spacing: 3) {
            TripCountdown(context: context)
              .font(.headline.weight(.semibold))
              .foregroundStyle(.white)
              .frame(width: 78, alignment: .trailing)
              .multilineTextAlignment(.trailing)
            Text(state.timerLabel ?? state.arrivalLabel ?? "")
              .font(.caption2)
              .foregroundStyle(.secondary)
              .lineLimit(1)
          }
        }
      }
      if !typeSize.isAccessibilitySize, let nextText = state.navNextText, !nextText.isEmpty {
        HStack(spacing: 6) {
          if let nextManeuver = state.navNextManeuver, !nextManeuver.isEmpty {
            Image(systemName: maneuverSymbol(nextManeuver, mode: mode))
              .font(.caption.weight(.bold))
              .foregroundStyle(accent)
              .accessibilityHidden(true)
          }
          Text(nextText)
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
            .lineLimit(1)
        }
      }
      if let navProgress = state.navProgress {
        ProgressView(value: min(1.0, max(0.0, navProgress)), total: 1.0)
          .tint(accent)
          .labelsHidden()
      } else {
        ProgressView(
          timerInterval: Date(timeIntervalSince1970: state.startAt)...Date(timeIntervalSince1970: max(state.startAt + 1, state.endAt)),
          countsDown: false
        )
        .tint(accent)
        .labelsHidden()
      }
    }
    .foregroundStyle(.white)
    .environment(\.colorScheme, .dark)
    .environment(\.locale, Locale(identifier: state.locale ?? Locale.current.identifier))
  }
}

private struct TripCountdown: View {
  let context: ActivityViewContext<TripAttributes>

  var body: some View {
    Group {
      if context.state.phase == "arrived" {
        Image(systemName: "checkmark.circle.fill")
          .accessibilityLabel(context.state.phaseLabel ?? context.state.title)
      } else {
        let end = context.isStale ? context.state.endAt : context.state.countdownAt
        let start = context.state.timerStartAt ?? min(Date().timeIntervalSince1970, context.state.startAt)
        Text(timerInterval: Date(timeIntervalSince1970: min(start, end - 1))...Date(timeIntervalSince1970: end),
             countsDown: true).monospacedDigit()
      }
    }
    .lineLimit(1).minimumScaleFactor(0.75)
    .environment(\.locale, Locale(identifier: context.state.locale ?? Locale.current.identifier))
  }
}

private struct TripService: View {
  let context: ActivityViewContext<TripAttributes>
  var compact = false

  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: context.isStale ? "clock" : transitSymbol(context.state.mode ?? "walk"))
        .accessibilityHidden(true)
      if !context.isStale && context.state.mode != "walk" {
        Text(context.state.line).lineLimit(1).minimumScaleFactor(0.75)
      }
    }
    .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.bold))
    .foregroundStyle(compact || context.isStale ? tripAccent : Color(hex: context.state.lineFg))
    .padding(.horizontal, compact ? 0 : 9).padding(.vertical, compact ? 0 : 6)
    .background {
      if !compact && !context.isStale {
        RoundedRectangle(cornerRadius: 8).fill(Color(hex: context.state.lineBg))
      }
    }
    .accessibilityLabel(context.isStale ? context.state.staleTitle : context.state.title)
  }
}

private struct TripSummary: View {
  let context: ActivityViewContext<TripAttributes>
  var island = false
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !island {
        HStack(spacing: 10) {
          TripService(context: context, compact: typeSize.isAccessibilitySize)
          Text(context.isStale ? (typeSize.isAccessibilitySize ? context.state.staleLabel : context.state.brand) : context.state.phaseLabel ?? context.state.title)
            .font(.subheadline.weight(.semibold)).lineLimit(1)
          Spacer(minLength: 0)
          if !typeSize.isAccessibilitySize {
            Text(context.state.arrivalLabel ?? "").font(.caption).foregroundStyle(.secondary)
              .lineLimit(1).monospacedDigit()
          }
        }
      }
      HStack(alignment: .top, spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          Text(context.isStale ? context.state.destination ?? context.state.staleTitle : context.state.targetName ?? context.state.title)
            .font(.headline).lineLimit(island && !typeSize.isAccessibilitySize ? 2 : 1)
          if !typeSize.isAccessibilitySize {
            Text(context.isStale ? context.state.staleLabel : context.state.detail ?? context.state.subtitle)
              .font(.caption).foregroundStyle(.secondary).lineLimit(island ? 2 : 1)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if !island {
          VStack(alignment: .trailing, spacing: 3) {
            TripCountdown(context: context).font(.title2.weight(.semibold)).foregroundStyle(tripAccent)
              .frame(width: 94, alignment: .trailing).multilineTextAlignment(.trailing)
            Text(context.isStale ? context.state.arrivalLabel ?? "" : context.state.timerLabel ?? "")
              .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
          }
        }
      }
      if context.state.phase != "arrived" {
        ProgressView(timerInterval: Date(timeIntervalSince1970: context.state.startAt)...Date(timeIntervalSince1970: max(context.state.startAt + 1, context.state.endAt)),
                     countsDown: false)
          .tint(tripAccent).labelsHidden()
          .accessibilityLabel(context.state.arrivalLabel ?? context.state.staleTitle)
      }
    }
    .foregroundStyle(.white)
    .environment(\.colorScheme, .dark)
    .environment(\.locale, Locale(identifier: context.state.locale ?? Locale.current.identifier))
  }
}

struct KilometrLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: TripAttributes.self) { context in
      Group {
        if isNavGuidanceActive(context) {
          NavTurnSummary(context: context)
        } else {
          TripSummary(context: context)
        }
      }
      .padding(16)
      .activityBackgroundTint(Color(red: 0.067, green: 0.078, blue: 0.078))
      .activitySystemActionForegroundColor(.white)
      .widgetURL(URL(string: context.attributes.deepLink))
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          if isNavGuidanceActive(context) {
            NavManeuverBadge(
              maneuver: context.state.navManeuver ?? "straight",
              mode: context.state.navMode ?? "walk",
              size: 42
            )
          } else {
            TripService(context: context)
          }
        }
        DynamicIslandExpandedRegion(.trailing) {
          if isNavGuidanceActive(context) {
            VStack(alignment: .trailing, spacing: 2) {
              Text(context.state.navDistance ?? "")
                .font(.title3.weight(.bold))
                .monospacedDigit()
                .foregroundStyle(navAccentColor(context.state))
                .lineLimit(1)
              HStack(spacing: 4) {
                Text(context.state.timerLabel ?? "")
                  .font(.caption2)
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
                TripCountdown(context: context)
                  .font(.caption2.weight(.semibold))
                  .foregroundStyle(.secondary)
              }
            }
          } else {
            VStack(alignment: .trailing, spacing: 2) {
              TripCountdown(context: context).font(.title3.weight(.semibold))
                .frame(width: 90, alignment: .trailing).multilineTextAlignment(.trailing)
              Text(context.isStale ? context.state.arrivalLabel ?? "" : context.state.timerLabel ?? "")
                .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
            .foregroundStyle(tripAccent)
          }
        }
        DynamicIslandExpandedRegion(.bottom) {
          if isNavGuidanceActive(context) {
            NavTurnSummary(context: context, island: true).padding(.top, 4)
          } else {
            TripSummary(context: context, island: true).padding(.top, 4)
          }
        }
      } compactLeading: {
        if isNavGuidanceActive(context) {
          Image(systemName: maneuverSymbol(context.state.navManeuver ?? "straight", mode: context.state.navMode ?? "walk"))
            .font(.system(size: 15, weight: .bold))
            .foregroundStyle(navAccentColor(context.state))
            .accessibilityLabel(context.state.navInstruction ?? context.state.title)
        } else {
          TripService(context: context, compact: true)
        }
      } compactTrailing: {
        if isNavGuidanceActive(context) {
          Text(context.state.navDistance ?? "")
            .font(.caption.weight(.bold))
            .monospacedDigit()
            .foregroundStyle(navAccentColor(context.state))
            .lineLimit(1)
            .minimumScaleFactor(0.75)
        } else {
          TripCountdown(context: context).font(.caption.weight(.semibold))
            .foregroundStyle(tripAccent).frame(width: 60).multilineTextAlignment(.trailing)
        }
      } minimal: {
        if isNavGuidanceActive(context) {
          Image(systemName: maneuverSymbol(context.state.navManeuver ?? "straight", mode: context.state.navMode ?? "walk"))
            .font(.system(size: 14, weight: .bold))
            .foregroundStyle(navAccentColor(context.state))
            .accessibilityLabel(context.state.navInstruction ?? context.state.title)
        } else {
          Image(systemName: context.state.phase == "arrived" ? "checkmark" : context.isStale ? "clock" : transitSymbol(context.state.mode ?? "walk"))
            .foregroundStyle(tripAccent)
            .accessibilityLabel(context.isStale ? context.state.staleTitle : context.state.title)
        }
      }
      .widgetURL(URL(string: context.attributes.deepLink))
      .keylineTint(isNavGuidanceActive(context) ? navAccentColor(context.state) : tripAccent)
    }
  }
}
