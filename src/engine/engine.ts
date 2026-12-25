import { EventEmitter } from 'node:events';

import { player as markPlayer, title as markTitle } from '../diagnostics.js';
import { describe } from '../errors.js';
import type { Clock, TimerHandle } from './clock.js';
import { CREDITED_TYPES, creditsRanges, type CreditsRange } from './credits.js';
import type {
  EngineEvent,
  EngineEventType,
  EngineSettings,
  Logger,
  Marker,
  PlaybackState,
  PlayerActivity,
  PlayerSnapshot,
  PlayingNotification,
  SessionInfo,
  WebhookEvent,
} from './types.js';

export interface EngineDependencies {
  clock: Clock;
  log: Logger;
  /** Looks up player, user and media for a session that arrived without a webhook. */
  resolveSession(playerId: string, sessionKey: string): Promise<SessionInfo | undefined>;
  getMarkers(ratingKey: string): Promise<readonly Marker[]>;
  /**
   * Whether an item can have credits. Defaults to movies and episodes; the platform also excludes
   * "Other Videos" libraries, whose items are movies to Plex but have no credits.
   */
  hasCredits?(media: SessionInfo['media']): boolean | Promise<boolean>;
  /**
   * Called when a player that is busy with one item reports a stop for an item it was never seen
   * playing. The player has moved on without saying so; the caller checks Plex's session list.
   */
  strayStop?(playerId: string): void;
  /** Overrides STRAY_STOP_MIN_MS, for tests. */
  strayStopMinMs?: number;
}

interface PlayerRecord {
  readonly id: string;
  /** Incremented whenever the session is replaced, so late async results are discarded. */
  generation: number;
  ratingKey?: string;
  sessionKey?: string;
  session?: SessionInfo;
  ready: boolean;
  ignored: boolean;
  raw: PlaybackState;
  activity: PlayerActivity;
  positionMs: number;
  observedAt: number;
  /** The position in the latest report, as reported. */
  reportedMs?: number;
  /** When a notification last gave the position; a webhook's own can be older (see observeWebhook). */
  notifiedAt?: number;
  /** When the current item was first seen. */
  startedAt: number;
  /** The item before the current one, so a late stop for it is told apart from a stray one. */
  previousRatingKey?: string;
  /** False until Plex has reported a position for the current item. */
  positionKnown: boolean;
  /** Where the credits are: empty when there are none, undefined until markers are known. */
  credits: CreditsRange[] | undefined;
  /** True when the credits come from Plex's markers, not from the percentage fallback. */
  creditsMarked: boolean;
  /** True when the latest position report was a jump backwards. */
  jumpedBack: boolean;
  inCredits: boolean;
  /** Intro markers, empty when there are none. */
  intro: CreditsRange[];
  inIntro: boolean;
  introTimer?: TimerHandle;
  creditsTimer?: TimerHandle;
  pauseTimer?: TimerHandle;
  stopTimer?: TimerHandle;
  /** The item that stopped, while the stop hold runs. */
  stoppedRatingKey?: string;
  /** True while a pause reported after the stop is checked against Plex's session list. */
  checkingPause: boolean;
  /** Retry of a session lookup that found nothing. */
  resolveTimer?: TimerHandle;
  /** While set, the start of a new item waits for its markers, or for a start in the credits to be confirmed (see startItem). */
  startTimer?: TimerHandle;
  /**
   * True when Plex's session list had no entry for this player and a placeholder session is in use.
   * The next webhook for the same item replaces it.
   */
  provisional: boolean;
}

type TimerKey = 'creditsTimer' | 'introTimer' | 'pauseTimer' | 'stopTimer' | 'resolveTimer' | 'startTimer';

const ACTIVE = new Set<PlaybackState>(['playing', 'buffering']);

/** A report this close to the previous one is the same position: the player is stuck, not seeking. */
const STALL_TOLERANCE_MS = 1_000;

/** A stray stop is only acted on once the current item has been playing this long (see strayStop). */
const STRAY_STOP_MIN_MS = 10_000;

/** Allowance for timers firing a millisecond early or late. */
const TIMER_TOLERANCE_MS = 1;

/**
 * Hold for a stop away from the end of an item. Autoplay can't follow such a stop, but an iPhone
 * seeking reports stopped and playing again 2 to 7 ms apart. Kept short: every stop waits this long.
 */
export const QUICK_STOP_HOLD_MS = 250;

/** A stop within this much of the end, or in the final tenth of the runtime, is a stop near the end. */
const END_ZONE_MS = 60_000;
const END_ZONE_FRACTION = 0.9;

/** With credits markers the end is known better: a stop this long before the credits, or later, is near the end. */
const CREDITS_RUNUP_MS = 15_000;

/**
 * Hold for a movie or trailer that stops near its end. Only episodes get an autoplay countdown, which
 * the full stop hold covers; this covers cinema trailers handing off to the movie.
 */
export const MOVIE_STOP_HOLD_MS = 4_000;

/** A webhook this soon after a notification repeats the same change; its own position can be stale. */
const WEBHOOK_ECHO_MS = 2_000;

/**
 * Plex can briefly leave a new session out of /status/sessions. A lookup that finds nothing is retried
 * this often before a placeholder is used; the webhook for the same play usually arrives first.
 */
const SESSION_RETRY_MS = 1_000;
const SESSION_RETRIES = 2;

/**
 * A new item that starts this far into its runtime (or past its end) could be starting in the
 * credits. Only such a start waits for the markers (MARKER_WAIT_MS at most); every other start
 * counts at once. Credits markers sit in the final tenth or so of movies and episodes.
 */
const LATE_START_FRACTION = 0.85;

/**
 * How long a late start waits at most for its markers, so a start in the credits goes straight to
 * the credits instead of passing through playing (lights down, then up again).
 */
const MARKER_WAIT_MS = 1_500;

/**
 * A new item that starts in the credits waits this long before it counts. Plex often reports the
 * previous item's position for the first moment of a new one, then jumps to the real one; a real
 * start in the credits (resuming at the end) still counts after this.
 */
const START_CONFIRM_MS = 2_500;

/**
 * Turns Plex server notifications and webhooks into playback events per player.
 *
 * Both sources report the same changes a few milliseconds apart; every input is applied
 * idempotently, so whichever arrives first wins and the other changes nothing.
 */
export class PlaybackEngine extends EventEmitter<{ event: [EngineEvent] }> {
  private readonly players = new Map<string, PlayerRecord>();
  private disposed = false;

  constructor(
    private readonly deps: EngineDependencies,
    private readonly settings: EngineSettings,
  ) {
    super();
  }

  /** `confirmed` is set when a pause reported after a stop turned out to be real (see checkLatePause). */
  handleNotification(notification: PlayingNotification, confirmed = false): void {
    if (this.disposed) {
      return;
    }
    if (notification.state === 'stopped') {
      // A late stop for the previous item must not end the one that replaced it.
      const playing = this.players.get(notification.clientIdentifier);
      if (playing && playing.ratingKey === notification.ratingKey) {
        this.stop(playing);
      } else if (playing) {
        this.checkStrayStop(playing, notification.ratingKey);
      }
      return;
    }
    const known = this.players.get(notification.clientIdentifier);
    if (!confirmed && known && notification.state === 'paused' && this.isHeld(known, notification.ratingKey)) {
      this.checkLatePause(known, notification.sessionKey, () => this.handleNotification(notification, true));
      return;
    }
    const player = this.player(notification.clientIdentifier);
    if (notification.state !== player.raw || notification.ratingKey !== player.ratingKey) {
      this.deps.log.debug('%s: Plex reports %s at %s (item %s)', label(player), notification.state, formatTime(notification.viewOffset), notification.ratingKey);
    }
    const fresh = this.isNewSession(player, notification.ratingKey, notification.sessionKey);
    if (fresh) {
      this.resetSession(player, notification.ratingKey, notification.sessionKey);
    } else {
      player.sessionKey ??= notification.sessionKey;
    }
    this.observe(player, notification.viewOffset, fresh);
    player.notifiedAt = this.deps.clock.now();
    this.setRaw(player, notification.state);
    if (fresh) {
      this.resolve(player);
    }
  }

  handleWebhook(webhook: WebhookEvent): void {
    const session = webhook.session;
    if (!session || this.disposed) {
      return;
    }
    if (webhook.event !== 'media.play' && webhook.event !== 'media.resume' && !this.players.has(session.playerId)) {
      return;
    }
    const player = this.player(session.playerId);
    switch (webhook.event) {
      case 'media.play':
      case 'media.resume': {
        const fresh = this.isNewSession(player, session.media.ratingKey);
        if (fresh) {
          this.resetSession(player, session.media.ratingKey);
        }
        this.observeWebhook(player, webhook, fresh);
        this.setRaw(player, 'playing');
        this.useWebhookSession(player, session);
        break;
      }
      case 'media.pause':
        if (player.ratingKey === session.media.ratingKey) {
          const pause = () => {
            this.observeWebhook(player, webhook, false);
            this.setRaw(player, 'paused');
            // An app reopened on a paused item: Plex often leaves it out of the session list, and
            // the webhook already names the player and item.
            this.useWebhookSession(player, session);
          };
          if (this.isHeld(player, session.media.ratingKey)) {
            this.checkLatePause(player, player.sessionKey ?? '', pause);
          } else {
            pause();
          }
        }
        break;
      case 'media.stop':
        if (player.ratingKey === session.media.ratingKey) {
          this.stop(player);
        } else {
          this.checkStrayStop(player, session.media.ratingKey);
        }
        break;
    }
  }

  /**
   * Uses a webhook's position, unless a notification reported one moments ago: the webhook repeats
   * the same change and can carry the resume point saved before it (Start from Beginning).
   */
  private observeWebhook(player: PlayerRecord, webhook: WebhookEvent, fresh: boolean): void {
    const echo = player.notifiedAt !== undefined && this.deps.clock.now() - player.notifiedAt < WEBHOOK_ECHO_MS;
    if (webhook.viewOffset !== undefined && !echo) {
      this.observe(player, webhook.viewOffset, fresh);
    }
  }

  /** Whether this item has stopped and its stop hold is still running. */
  private isHeld(player: PlayerRecord, ratingKey: string): boolean {
    return player.stopTimer !== undefined && player.stoppedRatingKey === ratingKey;
  }

  /**
   * A pause reported just after the stop of the same item. Usually it is only late (reports can
   * arrive out of order) and must not undo the stop, or the sensors would stay on with nothing
   * playing. It is real when Plex still lists the session; the stop hold runs on meanwhile.
   */
  private checkLatePause(player: PlayerRecord, sessionKey: string, apply: () => void): void {
    if (player.checkingPause) {
      return;
    }
    player.checkingPause = true;
    const ratingKey = player.stoppedRatingKey;
    const generation = player.generation;
    this.deps.resolveSession(player.id, sessionKey).then((session) => {
      player.checkingPause = false;
      // Once the hold has ended there is nothing to undo; if it is paused after all, the next report says so.
      if (this.disposed || generation !== player.generation || player.stopTimer === undefined) {
        return;
      }
      if (session?.media.ratingKey === ratingKey) {
        apply();
      } else {
        this.deps.log.debug('%s: a pause reported after the stop is late; Plex no longer lists the session', label(player));
      }
    }, (error: unknown) => {
      player.checkingPause = false;
      this.deps.log.debug('%s: could not check a pause reported after the stop (%s); keeping the stop', label(player), describe(error));
    });
  }

  /** Uses the player and item a webhook named, instead of waiting for (or keeping) a placeholder. */
  private useWebhookSession(player: PlayerRecord, session: SessionInfo): void {
    if (player.ratingKey !== session.media.ratingKey) {
      return;
    }
    if (!player.ready) {
      this.clearTimer(player, 'resolveTimer');
      this.resolve(player, session);
    } else if (player.provisional) {
      this.adopt(player, session);
    }
  }

  /**
   * A stop for an item this player was never seen playing, while it is busy with another. The
   * play of that item went unreported, so the tracked item has most likely ended too. A late stop
   * for the previous item is normal after autoplay and changes nothing.
   */
  private checkStrayStop(player: PlayerRecord, ratingKey: string): void {
    if (player.activity === 'idle' || ratingKey === player.previousRatingKey || ratingKey === player.stoppedRatingKey) {
      return;
    }
    if (this.deps.clock.now() - player.startedAt < (this.deps.strayStopMinMs ?? STRAY_STOP_MIN_MS)) {
      return;
    }
    this.deps.log.debug('%s: stop reported for another item (%s); checking whether it still plays', label(player), ratingKey);
    this.deps.strayStop?.(player.id);
  }

  snapshot(playerId: string): PlayerSnapshot {
    const player = this.players.get(playerId);
    return {
      playerId,
      activity: player?.ignored ? 'idle' : (player?.activity ?? 'idle'),
      inCredits: player?.inCredits ?? false,
      inIntro: player?.inIntro ?? false,
      positionMs: player ? Math.round(this.position(player)) : 0,
      session: player?.session,
    };
  }

  snapshots(): PlayerSnapshot[] {
    return [...this.players.keys()].map((id) => this.snapshot(id));
  }

  /**
   * Ends whatever a player is doing, for a player Plex no longer lists. Unlike a `stopped`
   * notification it needs no item, so it also ends a player whose session is still being looked up.
   * It counts at once, unless it may still be the gap before the next episode (`mayAutoplay`) or a
   * stop hold is already running.
   */
  gone(playerId: string, mayAutoplay = false): void {
    const player = this.players.get(playerId);
    if (player && !this.disposed) {
      this.stop(player, mayAutoplay);
    }
  }

  /** Clears all timers and ignores everything from now on, including lookups still in flight. Call on shutdown. */
  dispose(): void {
    this.disposed = true;
    for (const player of this.players.values()) {
      this.clearTimers(player);
      player.generation += 1;
    }
    this.players.clear();
    this.removeAllListeners();
  }

  private player(id: string): PlayerRecord {
    let player = this.players.get(id);
    if (!player) {
      player = {
        id,
        generation: 0,
        ready: false,
        ignored: false,
        raw: 'stopped',
        activity: 'idle',
        positionMs: 0,
        observedAt: this.deps.clock.now(),
        startedAt: this.deps.clock.now(),
        positionKnown: false,
        credits: undefined,
        creditsMarked: false,
        jumpedBack: false,
        inCredits: false,
        intro: [],
        inIntro: false,
        checkingPause: false,
        provisional: false,
      };
      this.players.set(id, player);
    }
    return player;
  }

  private isNewSession(player: PlayerRecord, ratingKey: string, sessionKey?: string): boolean {
    if (player.ratingKey !== ratingKey) {
      return true;
    }
    return sessionKey !== undefined && player.sessionKey !== undefined && player.sessionKey !== sessionKey;
  }

  /**
   * Forgets the current item and starts tracking `ratingKey`, if given. Activity is kept, so autoplay to
   * the next item never passes through idle.
   */
  private resetSession(player: PlayerRecord, ratingKey?: string, sessionKey?: string): void {
    this.clearTimers(player);
    player.generation += 1;
    if (player.ratingKey !== undefined && player.ratingKey !== ratingKey) {
      player.previousRatingKey = player.ratingKey;
    }
    player.startedAt = this.deps.clock.now();
    player.reportedMs = undefined;
    player.notifiedAt = undefined;
    player.ratingKey = ratingKey;
    player.sessionKey = sessionKey;
    player.session = undefined;
    player.ready = false;
    player.ignored = false;
    player.provisional = false;
    player.positionKnown = false;
    player.credits = undefined;
    player.creditsMarked = false;
    player.jumpedBack = false;
    player.inCredits = false;
    player.intro = [];
    player.inIntro = false;
  }

  private resolve(player: PlayerRecord, known?: SessionInfo, attempt = 0): void {
    const generation = player.generation;
    if (known) {
      this.complete(player, generation, known);
      return;
    }
    const ratingKey = player.ratingKey ?? '';
    const placeholder = () => {
      if (generation === player.generation && !player.ready) {
        player.provisional = true;
        this.complete(player, generation, unknownSession(player.id, ratingKey));
      }
    };
    this.deps.resolveSession(player.id, player.sessionKey ?? '').then(
      (session) => {
        if (generation !== player.generation || player.ready) {
          return;
        }
        if (session) {
          this.complete(player, generation, session);
        } else if (attempt < SESSION_RETRIES) {
          this.deps.log.debug('%s: Plex does not list this session yet; checking again in %ds', label(player), SESSION_RETRY_MS / 1000);
          player.resolveTimer = this.deps.clock.setTimeout(() => {
            player.resolveTimer = undefined;
            if (generation === player.generation && !player.ready) {
              this.resolve(player, undefined, attempt + 1);
            }
          }, SESSION_RETRY_MS);
        } else {
          placeholder();
        }
      },
      (error: unknown) => {
        this.deps.log.warn('Could not read the Plex session for %s: %s', player.id, describe(error));
        placeholder();
      },
    );
  }

  /** Replaces a placeholder session with the one a webhook brought, so sensors see the real player and item. */
  private adopt(player: PlayerRecord, session: SessionInfo): void {
    this.deps.log.debug('%s: player and item now known from the webhook', label({ ...player, session }));
    this.clearTimer(player, 'creditsTimer');
    this.clearTimer(player, 'introTimer');
    player.generation += 1;
    player.ready = false;
    player.provisional = false;
    player.credits = undefined;
    player.inCredits = false;
    player.intro = [];
    player.inIntro = false;
    this.complete(player, player.generation, session);
  }

  private complete(player: PlayerRecord, generation: number, session: SessionInfo): void {
    if (generation !== player.generation || player.ready) {
      return;
    }
    player.session = session;
    player.ready = true;
    const durationMs = session.media.durationMs;
    const minimum = this.settings.minItemLengthMs;
    player.ignored = minimum > 0 && durationMs !== undefined && durationMs < minimum;
    if (player.ignored) {
      this.deps.log.debug('%s: ignoring "%s", shorter than the minimum item length', label(player), markTitle(session.media.title));
      return;
    }

    if (ACTIVE.has(player.raw)) {
      this.begin(player, generation);
    } else if (player.raw === 'paused') {
      this.knownPaused(player, generation);
    }

    const credited = Promise.resolve(this.deps.hasCredits?.(session.media) ?? CREDITED_TYPES.has(session.media.type))
      .catch(() => CREDITED_TYPES.has(session.media.type));
    Promise.all([session.media.live ? [] : this.deps.getMarkers(session.media.ratingKey), credited]).then(
      ([markers, hasCredits]) => this.applyMarkers(player, generation, markers, hasCredits),
      (error: unknown) => {
        this.deps.log.warn('Could not read credits markers for "%s": %s', markTitle(session.media.title), describe(error));
        void credited.then((hasCredits) => this.applyMarkers(player, generation, [], hasCredits));
      },
    );
  }

  /**
   * Playback of a new item: counts the moment Plex reports it, except that a start late in the
   * item waits (MARKER_WAIT_MS at most) for markers not read yet.
   */
  private begin(player: PlayerRecord, generation: number): void {
    const duration = player.session?.media.durationMs;
    const late = duration !== undefined && duration > 0 && player.positionKnown && this.position(player) >= duration * LATE_START_FRACTION;
    if (late && player.credits === undefined) {
      player.startTimer = this.deps.clock.setTimeout(() => {
        player.startTimer = undefined;
        this.startItem(player, generation, false);
      }, MARKER_WAIT_MS);
    } else {
      this.startItem(player, generation, false);
    }
  }

  /**
   * Starts a new item once its markers are known (or MARKER_WAIT_MS has passed). A start in the
   * credits waits START_CONFIRM_MS first, then goes straight to the credits, so neither a stale
   * position nor a real resume at the end turns the lights down and up again.
   */
  private startItem(player: PlayerRecord, generation: number, confirmed: boolean): void {
    if (generation !== player.generation || !player.ready || player.ignored) {
      return;
    }
    this.clearTimer(player, 'startTimer');
    if (player.raw === 'paused') {
      this.knownPaused(player, generation);
      return;
    }
    if (!ACTIVE.has(player.raw)) {
      return;
    }
    const inCredits = this.creditsAt(player, this.position(player)) !== undefined;
    if (inCredits && !confirmed) {
      this.deps.log.debug('%s: starts in the credits; waiting %ss in case Plex moves it', label(player), START_CONFIRM_MS / 1000);
      player.startTimer = this.deps.clock.setTimeout(() => {
        player.startTimer = undefined;
        this.startItem(player, generation, true);
      }, START_CONFIRM_MS);
      return;
    }
    this.enterPlaying(player, 'play');
    this.scheduleMarkers(player);
  }

  /** Playing from here on. In the credits both are known before either event, so sensors never pass through playing. */
  private enterPlaying(player: PlayerRecord, type: 'play' | 'resume'): void {
    const entersCredits = !player.inCredits && player.positionKnown && this.entersCredits(player, this.position(player));
    player.activity = 'playing';
    if (entersCredits) {
      player.inCredits = true;
    }
    this.emitEvent(player, type);
    if (entersCredits) {
      this.emitEvent(player, 'credits.start');
    }
  }

  /** Already paused when it became known (Homebridge restarted, or the app opened on a paused item): a pause once it has lasted the debounce. */
  private knownPaused(player: PlayerRecord, generation: number): void {
    const enter = () => {
      player.pauseTimer = undefined;
      // Not only when idle: the next item after autoplay can open paused, with the last one still counted as playing.
      if (generation === player.generation && player.raw === 'paused' && player.activity !== 'paused') {
        this.enterPaused(player);
      }
    };
    if (this.settings.pauseDebounceMs <= 0) {
      enter();
    } else if (player.pauseTimer === undefined) {
      player.pauseTimer = this.deps.clock.setTimeout(enter, this.settings.pauseDebounceMs);
    }
  }

  /** The credits range a position is in (from where it starts counting), or undefined. */
  private creditsAt(player: PlayerRecord, position: number): CreditsRange | undefined {
    const offset = this.settings.creditsOffsetMs;
    return (player.credits ?? []).find((range) => position >= range.startMs + offset - TIMER_TOLERANCE_MS && position < range.endMs);
  }

  /**
   * Whether playback at a position outside the credits so far is in them now. A small rewind from a
   * mid-credits scene back into the end of the credits keeps the scene state.
   */
  private entersCredits(player: PlayerRecord, position: number): boolean {
    const range = this.creditsAt(player, position);
    const backIntoEnd = player.jumpedBack && range !== undefined && range.endMs !== Infinity && range.endMs - position <= this.settings.rearmDistanceMs;
    return range !== undefined && !backIntoEnd;
  }

  private applyMarkers(player: PlayerRecord, generation: number, markers: readonly Marker[], credited: boolean): void {
    if (generation !== player.generation) {
      return;
    }
    const media = player.session?.media;
    player.credits = credited ? creditsRanges(markers, media?.durationMs, this.settings, media?.type) : [];
    player.intro = markers.filter((marker) => marker.type === 'intro' && marker.endMs > marker.startMs)
      .map((marker) => ({ startMs: marker.startMs, endMs: marker.endMs }));
    const range = (r: { startMs: number; endMs: number }) => `${formatTime(r.startMs)}-${r.endMs === Infinity ? 'end' : formatTime(r.endMs)}`;
    const fromMarkers = markers.some((marker) => marker.type === 'credits');
    player.creditsMarked = fromMarkers && player.credits.length > 0;
    this.deps.log.debug('%s: "%s" credits %s; intros %s', label(player), markTitle(media?.title),
      !credited ? `none (${media?.live ? 'Live TV' : 'this library or media type never gets credits'})`
        : player.credits.length === 0 ? 'none (no marker, and the percentage fallback is off)'
          : `${player.credits.map(range).join(', ')}${fromMarkers ? ` (${this.settings.creditsMode} mode)` : ` (no marker: ${this.settings.fallbackPercent}% of the runtime)`}`,
      player.intro.length === 0 ? 'none' : player.intro.map(range).join(', '));
    if (player.startTimer !== undefined) {
      this.startItem(player, generation, false);
      return;
    }
    this.scheduleMarkers(player);
  }

  /** Records a reported position, emitting `seek` when it is far from where playback should be. */
  private observe(player: PlayerRecord, positionMs: number, fresh: boolean): void {
    const now = this.deps.clock.now();
    const expected = this.position(player, now);
    const wasKnown = player.positionKnown;
    // Reported again at the same spot while it should have moved on: the player is stuck (an end
    // screen, a stalled stream), not seeking back. The position still follows the report.
    const stalled = wasKnown && player.reportedMs !== undefined && positionMs < expected
      && Math.abs(positionMs - player.reportedMs) <= STALL_TOLERANCE_MS;
    player.positionMs = positionMs;
    player.reportedMs = positionMs;
    player.observedAt = now;
    player.positionKnown = true;
    const tracked = wasKnown && !fresh && player.ready && !player.ignored && player.activity !== 'idle';
    const jumped = tracked && !stalled && Math.abs(positionMs - expected) > this.settings.seekThresholdMs;
    player.jumpedBack = jumped && positionMs < expected;
    if (jumped) {
      this.emitEvent(player, 'seek');
    }
  }

  private setRaw(player: PlayerRecord, raw: PlaybackState): void {
    player.raw = raw;
    if (player.stopTimer !== undefined) {
      this.deps.clock.clearTimeout(player.stopTimer);
      player.stopTimer = undefined;
      this.deps.log.debug('%s: %s within the stop hold, so it is not a stop', label(player),
        player.ratingKey === player.stoppedRatingKey ? 'playback resumed' : 'the next item started');
    }
    if (!player.ready || player.ignored) {
      return;
    }

    if (ACTIVE.has(raw)) {
      if (player.pauseTimer !== undefined) {
        this.deps.clock.clearTimeout(player.pauseTimer);
        player.pauseTimer = undefined;
        this.deps.log.debug('%s: pause shorter than the pause debounce (%ss), ignored', label(player), this.settings.pauseDebounceMs / 1000);
      }
      if (player.activity === 'paused') {
        this.enterPlaying(player, 'resume');
      } else if (player.activity === 'idle' && player.startTimer === undefined) {
        this.begin(player, player.generation);
      }
    } else if (raw === 'paused' && player.activity === 'playing' && player.pauseTimer === undefined) {
      const debounce = this.settings.pauseDebounceMs;
      if (debounce <= 0) {
        this.enterPaused(player);
      } else {
        player.pauseTimer = this.deps.clock.setTimeout(() => {
          player.pauseTimer = undefined;
          if (player.raw === 'paused') {
            this.enterPaused(player);
          }
        }, debounce);
      }
    }
    this.scheduleMarkers(player);
  }

  private enterPaused(player: PlayerRecord): void {
    player.activity = 'paused';
    this.emitEvent(player, 'pause');
  }

  private stop(player: PlayerRecord, mayAutoplay = true): void {
    const position = this.position(player);
    if (player.raw === 'playing') {
      // Freeze the position where playback stopped, so the stop event and a resume compare against it.
      player.positionMs = position;
      player.observedAt = this.deps.clock.now();
    }
    player.raw = 'stopped';
    this.clearTimer(player, 'creditsTimer');
    for (const key of ['pauseTimer', 'introTimer', 'startTimer'] as const) {
      this.clearTimer(player, key);
    }
    if (player.stopTimer !== undefined || player.ratingKey === undefined) {
      return;
    }
    if (!mayAutoplay || !player.ready || player.ignored || this.settings.stopHoldMs <= 0) {
      this.finish(player);
      return;
    }
    player.stoppedRatingKey = player.ratingKey;
    const nearEnd = this.nearEnd(player, position);
    const type = player.session?.media.type;
    const longest = !nearEnd ? QUICK_STOP_HOLD_MS : type === 'movie' || type === 'clip' ? MOVIE_STOP_HOLD_MS : Infinity;
    const hold = Math.min(longest, this.settings.stopHoldMs);
    if (nearEnd) {
      this.deps.log.debug('%s: stopped near the end; waiting %ds (stop hold) in case the next item autoplays', label(player), Math.round(hold / 1000));
    } else {
      this.deps.log.debug('%s: stopped at %s, away from the end; waiting %ss in case playback resumes', label(player), formatTime(position), hold / 1000);
    }
    player.stopTimer = this.deps.clock.setTimeout(() => {
      player.stopTimer = undefined;
      this.finish(player);
    }, hold);
  }

  /**
   * Whether a stop could be followed by another item: in, past or just before the credits, or within
   * a minute of the end; without credits markers, in the final tenth of the runtime. An unknown
   * position or runtime counts as near the end, except for Live TV.
   */
  private nearEnd(player: PlayerRecord, position: number): boolean {
    if (!player.positionKnown || player.inCredits) {
      return true;
    }
    const first = player.credits?.[0];
    if (first && position >= first.startMs) {
      return true;
    }
    const media = player.session?.media;
    const duration = media?.durationMs;
    if (duration === undefined || duration <= 0) {
      // Live TV never autoplays; anything else without a known runtime is treated as possibly at its end.
      return !media?.live;
    }
    if (duration - position <= END_ZONE_MS) {
      return true;
    }
    return first && player.creditsMarked ? position >= first.startMs - CREDITS_RUNUP_MS : position >= duration * END_ZONE_FRACTION;
  }

  private finish(player: PlayerRecord): void {
    if (player.ready && !player.ignored && player.activity !== 'idle') {
      player.activity = 'idle';
      this.emitEvent(player, 'stop');
    }
    this.resetSession(player);
    // Forgotten until it plays again, so players that come and go don't pile up.
    this.players.delete(player.id);
  }

  /**
   * Re-times the credits and intro from the current position. Called on every new position and
   * state, so seeks and skips move the timers the moment Plex reports them.
   */
  private scheduleMarkers(player: PlayerRecord): void {
    if (player.startTimer !== undefined) {
      // Not started yet: waiting for markers, or to confirm a start in the credits. A report that
      // moves it out of the credits settles that at once.
      if (player.credits !== undefined && this.creditsAt(player, this.position(player)) === undefined) {
        this.startItem(player, player.generation, true);
      }
      return;
    }
    this.scheduleCredits(player);
    this.scheduleIntro(player);
  }

  /** Keeps `inIntro` in step with the position, with a timer for the next intro boundary. */
  private scheduleIntro(player: PlayerRecord): void {
    this.clearTimer(player, 'introTimer');
    if (!player.ready || player.ignored || !player.positionKnown || player.intro.length === 0) {
      return;
    }
    const position = this.position(player);
    const inside = player.intro.find((range) => position >= range.startMs - TIMER_TOLERANCE_MS && position < range.endMs);
    if (inside && !player.inIntro && player.raw !== 'stopped') {
      player.inIntro = true;
      this.emitEvent(player, 'intro.start');
    } else if (!inside && player.inIntro) {
      player.inIntro = false;
      this.emitEvent(player, 'intro.end');
    }
    if (player.raw !== 'playing') {
      return;
    }
    const next = inside ? inside.endMs : player.intro.find((range) => range.startMs > position)?.startMs;
    if (next !== undefined) {
      player.introTimer = this.deps.clock.setTimeout(() => {
        player.introTimer = undefined;
        this.scheduleIntro(player);
      }, Math.max(0, next - position));
    }
  }

  /**
   * Keeps `inCredits` in step with the position and sets a timer for the next credits boundary.
   * Small rewinds (Plex rewinds a little on resume) never change the credits state: a rewind that
   * lands within the re-arm distance of the credits it left keeps it.
   */
  private scheduleCredits(player: PlayerRecord): void {
    this.clearTimer(player, 'creditsTimer');
    const ranges = player.credits;
    if (!player.ready || player.ignored || !player.positionKnown || !ranges || ranges.length === 0) {
      return;
    }
    const position = this.position(player);
    const offset = this.settings.creditsOffsetMs;
    const rearm = this.settings.rearmDistanceMs;
    const startOf = (range: CreditsRange) => range.startMs + offset;
    const inside = ranges.find((range) => position >= startOf(range) - TIMER_TOLERANCE_MS && position < range.endMs);
    const next = ranges.find((range) => startOf(range) > position);

    if (player.inCredits && !inside) {
      const latched = position < startOf(ranges[0]!)
        ? position >= ranges[0]!.startMs - rearm
        : player.jumpedBack && next !== undefined && startOf(next) - position <= rearm;
      if (!latched) {
        player.inCredits = false;
        this.emitEvent(player, 'credits.cancel');
      }
    } else if (!player.inCredits && inside && ACTIVE.has(player.raw)) {
      if (this.entersCredits(player, position)) {
        player.inCredits = true;
        this.emitEvent(player, 'credits.start');
      }
    }

    if (player.raw !== 'playing') {
      return;
    }
    const boundary = player.inCredits
      ? (inside && inside.endMs !== Infinity ? inside.endMs : (inside ? undefined : next && startOf(next)))
      : (inside ? inside.endMs : next && startOf(next));
    if (boundary !== undefined && Number.isFinite(boundary)) {
      player.creditsTimer = this.deps.clock.setTimeout(() => {
        player.creditsTimer = undefined;
        player.jumpedBack = false;
        this.scheduleCredits(player);
      }, Math.max(0, boundary - position));
    }
  }

  /** Current position: the last report, advanced by the time since then while playing. */
  private position(player: PlayerRecord, now = this.deps.clock.now()): number {
    return player.positionMs + (player.raw === 'playing' ? now - player.observedAt : 0);
  }

  private emitEvent(player: PlayerRecord, type: EngineEventType): void {
    if (!player.session) {
      return;
    }
    const now = this.deps.clock.now();
    const event: EngineEvent = {
      type,
      at: now,
      playerId: player.id,
      session: player.session,
      positionMs: Math.round(this.position(player, now)),
    };
    this.emit('event', event);
  }

  private clearTimer(player: PlayerRecord, key: TimerKey): void {
    const timer = player[key];
    if (timer !== undefined) {
      this.deps.clock.clearTimeout(timer);
      player[key] = undefined;
    }
  }

  private clearTimers(player: PlayerRecord): void {
    for (const key of ['creditsTimer', 'pauseTimer', 'stopTimer', 'introTimer', 'resolveTimer', 'startTimer'] as const) {
      this.clearTimer(player, key);
    }
  }
}

function unknownSession(playerId: string, ratingKey: string): SessionInfo {
  return { playerId, media: { ratingKey, title: '', type: 'unknown' } };
}

function label(record: PlayerRecord): string {
  return markPlayer(record.session?.playerTitle ?? record.id);
}

function formatTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
