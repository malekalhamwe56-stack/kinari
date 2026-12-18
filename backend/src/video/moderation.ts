export interface VideoModerationOutcome {
  state: 'passed' | 'flagged';
  labels: Array<{ label: string; confidence: number }>;
}

/** Automated screening is ASSISTIVE. Anything other than a confident pass goes to a human reviewer. */
export interface VideoModerator {
  readonly name: string;
  /** frames: paths of extracted JPEG frames. Throw on provider outage (the worker retries, then escalates to humans). */
  screen(frames: string[]): Promise<VideoModerationOutcome>;
}

/**
 * Default when no moderation provider is configured: nothing is auto-approved; every video waits for a
 * human decision. Safe-by-default (slower, never unsafe).
 */
export class HumanOnlyModerator implements VideoModerator {
  readonly name = 'human_only';
  async screen(): Promise<VideoModerationOutcome> { return { state: 'flagged', labels: [{ label: 'no_automated_screening_configured', confidence: 1 }] }; }
}

/** Scriptable moderator for tests. */
export class MockModerator implements VideoModerator {
  readonly name = 'mock';
  failTimes = 0; outcome: VideoModerationOutcome = { state: 'passed', labels: [] }; calls = 0;
  async screen(): Promise<VideoModerationOutcome> {
    this.calls++;
    if (this.failTimes > 0) { this.failTimes--; throw new Error('moderation provider unavailable'); }
    return this.outcome;
  }
}
