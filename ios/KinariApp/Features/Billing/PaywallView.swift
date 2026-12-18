import SwiftUI
import StoreKit
import KinariKit

/// StoreKit 2 paywall. Prices and names come from the App Store (already localized and currency-correct).
/// Only Apple In-App Purchase is used: no external links or other payment processors.
struct PaywallView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let loc = model.loc
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.m) {
                    Text(loc.t(.premiumTitle)).font(Typo.display)
                    Text(loc.t(.premiumLocked)).foregroundStyle(Palette.muted)
                    if let store = model.store {
                        if let e = store.entitlements { Text(tierName(e.tier, loc)).font(Typo.headline) }
                        ErrorBanner(loc: loc, key: store.errorKey)
                        if store.products.isEmpty { ProgressView().accessibilityLabel(loc.t(.commonLoading)) }
                        ForEach(store.products.filter { StoreManager.subscriptionIds.contains($0.id) }, id: \.id) { product in
                            Button { Task { await store.purchase(product) } } label: {
                                HStack { VStack(alignment: .leading) { Text(product.displayName).font(Typo.headline); Text(product.description).font(Typo.caption).foregroundStyle(Palette.muted) }
                                         Spacer(); Text(product.displayPrice).font(Typo.headline) }
                                .padding().background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control)).overlay(RoundedRectangle(cornerRadius: Radius.control).stroke(Palette.primary.opacity(0.4)))
                            }.disabled(store.isWorking).foregroundStyle(Palette.text)
                        }
                        SecondaryButton(title: loc.t(.premiumRestore)) { Task { await store.restore() } }
                    }
                    Text(loc.t(.premiumDisclosure)).font(Typo.caption).foregroundStyle(Palette.muted)
                }.padding(Spacing.m)
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(loc.t(.commonClose)) { dismiss() } } }
        }
    }
    private func tierName(_ t: Tier, _ loc: Localizer) -> String { switch t { case .free: return loc.t(.tierFree); case .premium: return "Premium"; case .elite: return "Elite" } }
}
