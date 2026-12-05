import type { EmbySession } from './types';

/** 1 s in Emby ticks (1 tick = 100 ns). */
export const TICKS_PER_SECOND = 10_000_000;

/** Playback position of one client, used to count the elapsed time between two server reports. */
export interface Progress {
    /** Id of the playing item */
    itemId: string;
    /** Position as last reported by the server (ticks) */
    rawTicks: number;
    /** Position in seconds at {@link Progress.at} */
    baseSec: number;
    /** Local time (ms) of {@link Progress.baseSec} */
    at: number;
    /** Duration in seconds (0 = unknown) */
    durationSec: number;
    /** True while playing (not paused) */
    running: boolean;
}

// Emby reports PositionTicks only when the client sends a progress report (about every 10 s, some apps
// less often), and repeats the same value in between. A new base is therefore only taken when the reported
// value changes; the local clock is used so a clock difference between Emby and ioBroker cannot shift it.
/**
 * Updates the progress of a client from a session report.
 *
 * @param prev previous progress of the client
 * @param s current session
 * @param now current local time (ms)
 * @returns new progress, undefined if nothing is playing
 */
export function updateProgress(prev: Progress | undefined, s: EmbySession, now: number): Progress | undefined {
    const item = s.NowPlayingItem;
    if (!item) {
        return undefined;
    }
    const ps = s.PlayState ?? {};
    const itemId = item.Id ?? '';
    const rawTicks = typeof ps.PositionTicks === 'number' && ps.PositionTicks >= 0 ? ps.PositionTicks : 0;
    const running = ps.IsPaused !== true;
    const durationSec =
        typeof item.RunTimeTicks === 'number' && item.RunTimeTicks > 0 ? item.RunTimeTicks / TICKS_PER_SECOND : 0;

    if (prev && prev.itemId === itemId && prev.rawTicks === rawTicks) {
        if (prev.running === running) {
            return { ...prev, durationSec };
        }
        // paused or resumed without a new position: continue from the position shown right now
        return { ...prev, baseSec: elapsedAt(prev, now), at: now, durationSec, running };
    }
    return { itemId, rawTicks, baseSec: rawTicks / TICKS_PER_SECOND, at: now, durationSec, running };
}

/**
 * Elapsed seconds at a given time.
 *
 * @param p progress
 * @param now local time (ms)
 */
export function elapsedAt(p: Progress, now: number): number {
    const sec = p.running ? p.baseSec + Math.max(0, now - p.at) / 1000 : p.baseSec;
    return p.durationSec > 0 ? Math.min(sec, p.durationSec) : sec;
}

/**
 * Values of `media.elapsed` (s) and `command.seek` (%) at a given time.
 *
 * @param p progress
 * @param now local time (ms)
 */
export function progressValues(p: Progress, now: number): { elapsed: number; seek: number | null } {
    const elapsed = Math.round(elapsedAt(p, now));
    return {
        elapsed,
        seek: p.durationSec > 0 ? Math.min(100, Math.round((elapsedAt(p, now) / p.durationSec) * 1000) / 10) : null,
    };
}

/** Seconds `command.forward` skips ahead (as the Emby apps do by default). */
export const SKIP_FORWARD_SEC = 30;
/** Seconds `command.rewind` skips back (as the Emby apps do by default). */
export const SKIP_BACK_SEC = 10;

// The Emby apps (Android TV, web client) ignore the FastForward/Rewind play commands, but all of them
// support Seek. Skipping is therefore done as a seek relative to the locally counted position.
/**
 * Progress after skipping by a number of seconds, clamped to the item.
 *
 * @param p current progress (needs a known duration)
 * @param now local time (ms)
 * @param deltaSec seconds to skip (negative = back)
 * @returns new progress, undefined if the duration is unknown
 */
export function skipProgress(p: Progress, now: number, deltaSec: number): Progress | undefined {
    if (!(p.durationSec > 0)) {
        return undefined;
    }
    // stay one second before the end, otherwise some apps jump to the next item without playing the rest
    const baseSec = Math.max(0, Math.min(p.durationSec - 1, elapsedAt(p, now) + deltaSec));
    return { ...p, baseSec, at: now };
}
