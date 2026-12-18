import Foundation
import Observation
import StoreKit

/// StoreKit 2 purchases. The App Store is the only payment path (no external payment links or alternative processors).
/// Every transaction is verified by OUR SERVER (Apple-signed JWS checked against a pinned Apple root) before it unlocks anything;
/// the client's local `.verified` result is never trusted on its own. UNVERIFIED: needs a StoreKit config file / App Store Connect products.
@MainActor @Observable
public final class StoreManager {
    public static let subscriptionIds = ["app.kinari.premium.monthly", "app.kinari.premium.annual", "app.kinari.elite.monthly", "app.kinari.elite.annual"]
    public static let consumableIds = ["app.kinari.superlikes.5", "app.kinari.superlikes.25", "app.kinari.boost.1", "app.kinari.boost.5"]

    public private(set) var products: [Product] = []
    public private(set) var entitlements: Entitlements?
    public private(set) var isWorking = false
    public var errorKey: LKey?

    private let service: KinariService
    private var updatesTask: Task<Void, Never>?
    private var accountToken: UUID?

    public init(service: KinariService) { self.service = service }

    /// `accountId` becomes the transaction's appAccountToken, which binds the purchase to this account on the server.
    public func start(accountId: UUID) {
        accountToken = accountId
        updatesTask?.cancel()
        updatesTask = Task { [weak self] in
            for await result in Transaction.updates { await self?.handle(result) }          // renewals, refunds, Ask-to-Buy approvals
        }
        Task { await loadProducts(); await syncCurrentEntitlements() }
    }
    public func stop() { updatesTask?.cancel(); updatesTask = nil }

    public func loadProducts() async {
        do { products = try await Product.products(for: Self.subscriptionIds + Self.consumableIds).sorted { $0.price < $1.price } }
        catch { errorKey = .errorNetwork }
    }

    public func purchase(_ product: Product) async {
        guard let token = accountToken else { return }
        isWorking = true; defer { isWorking = false }
        do {
            switch try await product.purchase(options: [.appAccountToken(token)]) {
            case .success(let result): await handle(result)
            case .pending, .userCancelled: break                                           // Ask-to-Buy / cancelled: not an error
            @unknown default: break
            }
        } catch { errorKey = .errorGeneric }
    }

    public func restore() async {
        isWorking = true; defer { isWorking = false }
        do { try await AppStore.sync(); await syncCurrentEntitlements() } catch { errorKey = .errorGeneric }
    }

    public func syncCurrentEntitlements() async {
        for await result in Transaction.currentEntitlements { await handle(result) }
        if let e = try? await service.entitlements() { entitlements = e }
    }

    private func handle(_ result: VerificationResult<Transaction>) async {
        guard case .verified(let transaction) = result else { return }                    // unverified on device: ignore
        do {
            entitlements = try await service.verifyTransaction(jws: result.jwsRepresentation)
            await transaction.finish()                                                     // finish ONLY after the server confirmed
            errorKey = nil
        } catch let e as APIError {
            errorKey = e.messageKey                                                        // not finished: StoreKit redelivers it later
        } catch { errorKey = .errorGeneric }
    }
}
