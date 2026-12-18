import Foundation
import Observation

@MainActor @Observable
public final class DiscoveryViewModel {
    public private(set) var deck: [DiscoveryCard] = []
    public private(set) var isLoading = false
    public private(set) var exhausted = false
    public var errorKey: LKey?
    public var showPaywall = false
    public var lastMatch: SwipeResult?
    public var matchedCard: ProfileCard?
    public private(set) var canRewind = false

    private let service: DiscoveryServicing
    private var lastPassed: DiscoveryCard?
    private let prefetchThreshold = 5
    private var seen = Set<UUID>()

    public init(service: DiscoveryServicing) { self.service = service }

    public var current: DiscoveryCard? { deck.first }

    public func loadIfNeeded() async { if deck.isEmpty && !exhausted { errorKey = nil; await refill() } }

    /// Explicit user retry after a failed load: clears the old error first.
    public func retry() async { errorKey = nil; await refill() }

    public func refill() async {
        guard !isLoading else { return }
        isLoading = true; defer { isLoading = false }
        do {
            let page = try await service.discovery(limit: 20)
            let fresh = page.cards.filter { seen.insert($0.id).inserted }          // never show the same person twice in a session
            deck.append(contentsOf: fresh)
            exhausted = fresh.isEmpty && deck.isEmpty
            // A successful (pre)fetch must NOT clear errorKey: it may be the reason a swipe was just refused.
        } catch let e as APIError { errorKey = e.messageKey }
        catch { errorKey = .errorGeneric }
    }

    /// Optimistic: the card leaves the deck immediately; it is restored if the server refuses (e.g. daily limit).
    public func swipe(_ action: SwipeAction) async {
        guard let card = deck.first else { return }
        deck.removeFirst()
        if action == .pass { lastPassed = card; canRewind = true }
        do {
            let result = try await service.swipe(target: card.id, action: action)
            if result.matched { lastMatch = result; matchedCard = card.card }
            errorKey = nil
        } catch let e as APIError {
            deck.insert(card, at: 0)
            if action == .pass { lastPassed = nil; canRewind = false }
            switch e.code {
            case "ENTITLEMENT_REQUIRED", "SUPER_LIKE_BALANCE": showPaywall = true
            case "ALREADY_SWIPED": deck.removeFirst(); errorKey = nil              // already decided elsewhere (another device): just move on
            default: errorKey = e.messageKey
            }
        } catch { deck.insert(card, at: 0); errorKey = .errorGeneric }
        if deck.count < prefetchThreshold { await refill() }
    }

    public func rewind() async {
        guard canRewind else { return }
        do {
            guard let id = try await service.rewind() else { canRewind = false; return }
            if let back = lastPassed, back.id == id { deck.insert(back, at: 0) }
            else if let card = try? await service.profile(id) { deck.insert(DiscoveryCard(card: card, compat: nil, rank: 0), at: 0) }
            lastPassed = nil; canRewind = false; errorKey = nil
        } catch let e as APIError {
            if e.code == "ENTITLEMENT_REQUIRED" { showPaywall = true } else { errorKey = e.messageKey }
        } catch { errorKey = .errorGeneric }
    }

    public func dismissMatch() { lastMatch = nil; matchedCard = nil }
}
