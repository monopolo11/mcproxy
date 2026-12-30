import { AppError } from "./model.js";

/** Downstream sessions open at once, profile and toolkit sessions together. */
const LIMIT = 256;

/** One open session's place under the limit. */
export interface Slot {
  /** Client requests in progress; a listening stream (GET) is not one. */
  requests: number;
  close: () => void;
}

export class SessionLimit {
  /** Longest idle first: finishing a request moves a slot to the back. */
  private readonly slots = new Set<Slot>();
  /**
   * Takes a place for a new session, its initialize request already in
   * progress. When full, closes the longest idle session to make room.
   * Synchronous, so concurrent requests cannot both take the last place.
   */
  claim(close: () => void): Slot {
    if (this.slots.size >= LIMIT) {
      const idle = [...this.slots].find((slot) => !slot.requests);
      if (!idle)
        throw new AppError("session_limit", "Too many sessions", 503);
      this.slots.delete(idle);
      idle.close();
    }
    const slot = { requests: 1, close };
    this.slots.add(slot);
    return slot;
  }
  begin(slot: Slot) {
    slot.requests++;
  }
  end(slot: Slot) {
    slot.requests--;
    // A session that closed meanwhile stays released.
    if (this.slots.delete(slot)) this.slots.add(slot);
  }
  release(slot: Slot) {
    this.slots.delete(slot);
  }
}
