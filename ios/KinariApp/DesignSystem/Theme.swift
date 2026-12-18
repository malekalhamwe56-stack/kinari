import SwiftUI
import UIKit

/// Brand tokens (docs/BRAND.md). Contrast ratios were computed with the WCAG formula; the accent orange is for graphics only.
enum Palette {
    private static func dyn(_ light: UInt32, _ dark: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }
    static let background = dyn(0xFBF6EE, 0x1A1726)
    static let surface = dyn(0xFFFFFF, 0x252136)
    static let text = dyn(0x1E1B2E, 0xF4EFFA)
    static let muted = dyn(0x5E5870, 0xA59FB8)
    static let primary = dyn(0xC2431F, 0xFF8A63)        // text-bearing actions
    static let onPrimary = dyn(0xFFFFFF, 0x1A1726)
    static let accent = dyn(0xE8603C, 0xFF8A63)         // decorative only
    static let secondary = dyn(0x4B2E6F, 0xBFA6E8)
    static let success = dyn(0x2F6B4B, 0x7FD1A0)
    static let warning = dyn(0x8A5A00, 0xF2B34C)
    static let danger = dyn(0xB3261E, 0xFF8C85)
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

enum Spacing { static let xs: CGFloat = 4, s: CGFloat = 8, m: CGFloat = 16, l: CGFloat = 24, xl: CGFloat = 32 }
enum Radius { static let card: CGFloat = 24, control: CGFloat = 14 }

/// All text uses Dynamic Type styles. Headings use the system serif (New York), no custom font licensing.
enum Typo {
    static let display = Font.system(.largeTitle, design: .serif).weight(.semibold)
    static let title = Font.system(.title2, design: .serif).weight(.semibold)
    static let headline = Font.headline
    static let body = Font.body
    static let caption = Font.caption
}

enum Haptics {
    static func tap() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    static func success() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
    static func warning() { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
    static func match() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
}
