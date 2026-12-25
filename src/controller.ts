import type { EventEmitter } from 'node:events';

import { hasMediaConditions, WEBHOOK_EVENTS, type IntermissionConfig, type SensorConfig, type ServerConfig, type TriggerEvent } from './config.js';
import type { Clock, TimerHandle } from './engine/clock.js';
import { PlaybackEngine } from './engine/engine.js';
import type { EngineEvent, Logger, Marker, PlayingNotification, SessionInfo, WebhookEvent } from './engine/types.js';
import { webhookFromPayload } from './plex/convert.js';
import type { PlexWebhookPayload } from './plex/types.js';
import { PlexHttpError } from './plex/server.js';
import type { MediaFacts } from './plex/media-facts.js';
import { person as markPerson, player as markPlayer, title as markTitle } from './diagnostics.js';
import { describe } from './errors.js';
import type { PlayerBook } from './players.js';
import { contextOf, filterMismatch, isHome, matchesFilters, onDevice, mediaMatches, mediaMismatch, stateHolds, type MatchContext } from './sensors/rules.js';

/** The parts of PlexServer the controller uses. */
export interface ServerApi {
  playing(): Promise<PlayingNotification[]>;
  session(playerId: string, sessionKey: string): Promise<SessionInfo | undefined>;
}

export interface StreamApi extends EventEmitter<{
  playing: [PlayingNotification];
  notification: [type: string];
  connected: [];
  disconnected: [];
  reopened: [];
  down: [];
}> {
  readonly isConnected: boolean;
  start(): void;
  stop(): void;
}

/** Webhook payloads. The platform owns the receiver, shared by every server's controller. */
export type WebhookApi = EventEmitter<{ payload: [unknown] }>;

/** What was playing when a sensor changed, for commands. */
export interface ChangeContext {
  event?: string;
  session?: SessionInfo;
}

/** A HomeKit sensor or button, as one server's controller sees it. */
export interface SensorOutput {
  readonly config: SensorConfig;
  setActive(active: boolean, context?: ChangeContext): void;
  press(context?: ChangeContext): void;
}

export interface ControllerOptions {
  config: IntermissionConfig;
  /** The server this controller watches. */
  server: ServerConfig;
  log: Logger;
  clock: Clock;
  plex: ServerApi;
  stream: StreamApi;
  webhooks?: WebhookApi;
  getMarkers(ratingKey: string): Promise<readonly Marker[]>;
  /** Whether an item can have credits; see EngineDependencies.hasCredits. */
  hasCredits?(media: SessionInfo['media']): boolean | Promise<boolean>;
  /** Picture, rating and labels of an item, for sensors with media conditions. */
  getFacts?(ratingKey: string): Promise<MediaFacts | undefined>;
  sensors: readonly SensorOutput[];
  /** Called once when Plex rejects the saved sign-in. */
  onUnauthorized?(): void;
  /** Remembers players as they play, and follows a chosen player that Plex gives a new ID. */
  players?: PlayerBook;
  /** Whether a library (`serverId/sectionId`) holds video; trailers and extras count for those. */
  isVideoLibrary?(key: string): boolean;
  /** Overrides GONE_CHECK_MS, for tests. */
  goneCheckMs?: number;
  /** Overrides the engine's STRAY_STOP_MIN_MS, for tests. */
  strayStopMinMs?: number;
}

const WEBHOOK_ONLY = new Set<string>(WEBHOOK_EVENTS);

/** How long sensors keep their state from before a restart when Plex cannot be read. */
const STARTUP_GRACE_MS = 20_000;

/**
 * How often playback is checked against Plex's session list while something plays. An app that is
 * force-quit, crashes or loses power never reports a stop, so Plex sends none; the session just
 * leaves the list. A player missing from two checks in a row is counted as stopped.
 */
const GONE_CHECK_MS = 2 * 60_000;

/** Media details kept per item; plenty for a night of TV. */
const FACTS_CACHE_SIZE = 200;

/**
 * Connects Plex to the sensors: notifications and webhooks go into the playback engine, engine
 * events press buttons, and every change re-evaluates the state sensors.
 */
export class Controller {
  readonly engine: PlaybackEngine;
  private resyncTimer?: TimerHandle;
  /**
   * False until the first sync with Plex. Until then the sensors keep the state they had before
   * Homebridge restarted, so a hub reconnecting early never sees "Nothing Playing" mid-movie.
   */
  private ready = false;
  private readyTimer?: TimerHandle;
  private resyncing = false;
  private resyncAgain = false;
  /** Whether Plex's session list has been read since start. */
  private hasRead = false;
  private goneTimer?: TimerHandle;
  /** Active players that were missing from Plex's session list at the last check. */
  private readonly missing = new Set<string>();
  /** Players being checked after a stray stop (see confirmStopped). */
  private readonly confirming = new Set<string>();
  private unauthorized = false;
  private stopped = true;
  /** Media details by rating key: a value once read, or null while reading or when Plex had none. */
  private readonly facts = new Map<string, MediaFacts | null>();
  private readonly needsFacts: boolean;
  /** Every player some sensor is limited to. Empty when every sensor takes all players. */
  private readonly chosenPlayers: ReadonlySet<string>;
  /** Apps pinned to devices that share their name with another device. */
  private readonly pinnedApps: ReadonlySet<string>;
  /** Player names chosen as devices (lower case). */
  private readonly deviceNames: ReadonlySet<string>;
  /** Unwatched players already pointed out in the log this run. */
  private readonly pointedOut = new Set<string>();

  constructor(private readonly options: ControllerOptions) {
    this.engine = new PlaybackEngine({
      clock: options.clock,
      log: options.log,
      resolveSession: (playerId, sessionKey) => this.call(() => options.plex.session(playerId, sessionKey), undefined),
      getMarkers: (ratingKey) => this.call(() => options.getMarkers(ratingKey), []),
      hasCredits: options.hasCredits,
      strayStop: (playerId) => void this.confirmStopped(playerId),
      strayStopMinMs: options.strayStopMinMs,
    }, options.config.engine);

    const devices = options.sensors.flatMap((s) => s.config.filters.devices ?? []);
    this.pinnedApps = new Set(devices.flatMap((d) => d.apps));
    this.chosenPlayers = new Set([...options.sensors.flatMap((s) => s.config.filters.players), ...this.pinnedApps]);
    this.deviceNames = new Set(devices.filter((d) => d.apps.length === 0 && d.match).map((d) => d.match!.trim().toLowerCase()));
    this.needsFacts = options.getFacts !== undefined && options.sensors.some((s) => s.config.type !== 'button' && hasMediaConditions(s.config.media));
    this.engine.on('event', (event) => this.onEngineEvent(event));
    options.stream.on('playing', (notification) => {
      this.engine.handleNotification(notification);
      this.settleIfIdle();
    });
    options.stream.on('connected', () => {
      options.log.info('Connected to %s.', options.server.name);
      this.cancelResync();
      void this.resync();
    });
    // A quiet connection was replaced: anything missed while it was dead shows up in a re-read.
    options.stream.on('reopened', () => void this.resync());
    options.stream.on('disconnected', () => {
      if (!this.stopped) {
        options.log.warn('Lost the connection to %s. Reconnecting.', options.server.name);
        this.scheduleResync();
      }
    });
    options.webhooks?.on('payload', this.onWebhook);
  }

  start(): void {
    this.stopped = false;
    this.ready = false;
    this.readyTimer = this.options.clock.setTimeout(() => this.becomeReady(true), STARTUP_GRACE_MS);
    this.options.stream.start();
    // Read once without waiting for the notifications to connect: a rejected sign-in or an
    // unreachable server is reported at once, and the state is known sooner.
    void this.resync();
  }

  /**
   * After a read found playback but before any of it was known, a playback that ends produces no
   * event. With no player left, the state is known all the same: nothing plays.
   */
  private settleIfIdle(): void {
    if (!this.ready && !this.stopped && this.hasRead && this.engine.snapshots().length === 0) {
      this.becomeReady();
    }
  }

  private becomeReady(fromTimer = false): void {
    if (this.readyTimer) {
      this.options.clock.clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    if (!this.ready && !this.stopped) {
      if (fromTimer) {
        this.options.log.debug('No playback read from Plex within %ds of starting; sensors follow playback from now.', STARTUP_GRACE_MS / 1000);
      } else {
        this.options.log.debug('Playback read from Plex; sensors follow it from now (until then they kept their state from before the restart).');
      }
      this.ready = true;
      this.refreshStates();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.readyTimer) {
      this.options.clock.clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    this.cancelResync();
    if (this.goneTimer) {
      this.options.clock.clearTimeout(this.goneTimer);
      this.goneTimer = undefined;
    }
    this.options.webhooks?.off('payload', this.onWebhook);
    this.options.stream.stop();
    this.options.stream.removeAllListeners();
    this.engine.dispose();
  }

  /**
   * Reads current sessions and applies them, ending players Plex no longer lists. Runs at start,
   * when the notification stream connects or is reopened, and periodically while it is down.
   */
  async resync(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.resyncing) {
      // A read is under way, but it may have started before what this one is for (the stream
      // connecting after changes it missed): read once more when it finishes.
      this.resyncAgain = true;
      return;
    }
    this.resyncing = true;
    try {
      // Only players known before the read can be judged by it; one that starts meanwhile is newer than the list.
      const known = new Set(this.engine.snapshots().map((snapshot) => snapshot.playerId));
      const playing = await this.options.plex.playing();
      this.hasRead = true;
      const live = new Set(playing.map((entry) => entry.clientIdentifier));
      // Also players whose session is still being looked up: a play followed by a stop that was
      // missed (the connection was down) would otherwise end up as playback that never ends.
      for (const snapshot of this.engine.snapshots()) {
        if (known.has(snapshot.playerId) && !live.has(snapshot.playerId)) {
          // One read can fall between two episodes, so this keeps the stop hold.
          this.engine.gone(snapshot.playerId, true);
        }
      }
      for (const entry of playing) {
        this.engine.handleNotification(entry);
      }
      if (playing.length === 0) {
        // Nothing plays: the state is known now. Otherwise the first playback event makes it known.
        this.becomeReady();
      }
    } catch (error) {
      this.report(error, 'Cannot read playback from Plex');
    } finally {
      this.resyncing = false;
      if (this.resyncAgain) {
        this.resyncAgain = false;
        void this.resync();
      } else if (!this.options.stream.isConnected) {
        this.scheduleResync();
      }
    }
  }

  private onEngineEvent(event: EngineEvent): void {
    const { log } = this.options;
    log.debug('%s: %s on %s at %ds', event.type, markTitle(event.session.media.title),
      markPlayer(event.session.playerTitle ?? event.playerId), Math.round(event.positionMs / 1000));
    this.watchGone();
    if (event.type === 'play') {
      this.missing.delete(event.playerId);
      this.explainSensors(event.session);
      this.learnPlayer(event.session).catch((error: unknown) => this.options.log.error('Could not record the player: %s', describe(error)));
    }
    // States first: a button press is delivered to the hub at once and flushes queued state changes
    // with it, so a shortcut started by the press already sees the new states.
    if (this.ready) {
      this.refreshStates();
    } else {
      this.becomeReady();
    }
    this.pressButtons(event.type, this.context(event.session), event.session);
    if (!this.options.stream.isConnected) {
      this.scheduleResync();
    }
  }

  private readonly onWebhook = (raw: unknown): void => {
    const webhook = webhookFromPayload((raw ?? {}) as PlexWebhookPayload);
    if (!webhook) {
      return;
    }
    if (webhook.serverId && webhook.serverId !== this.options.server.id) {
      this.options.log.debug('Ignoring %s from another server.', webhook.event);
      return;
    }
    const session = webhook.session;
    this.options.log.debug('Webhook %s%s', webhook.event, session
      ? ` from ${markPlayer(session.playerTitle ?? session.playerId)} (${webhook.user ? markPerson(webhook.user) : 'unknown person'}), ${markTitle(session.media.title)}`
      : webhook.media ? `: ${markTitle(webhook.media.title)}` : '');
    this.engine.handleWebhook(webhook);
    this.settleIfIdle();
    if (WEBHOOK_ONLY.has(webhook.event)) {
      this.pressButtons(webhook.event as TriggerEvent, this.webhookContext(webhook), webhook.session);
    }
  };

  private webhookContext(webhook: WebhookEvent): MatchContext {
    const context = this.context(webhook.session, webhook.media);
    return { ...context, user: context.user ?? webhook.user };
  }

  private pressButtons(event: TriggerEvent, context: MatchContext, session?: SessionInfo): void {
    for (const sensor of this.options.sensors) {
      if (sensor.config.type === 'button' && sensor.config.events.includes(event) && matchesFilters(sensor.config.filters, context)) {
        this.options.log.info('%s: %s', sensor.config.name, event);
        sensor.press({ event, session });
      }
    }
  }

  /** A state sensor is on when any player that passes its filters meets its condition. */
  private refreshStates(): void {
    if (!this.ready) {
      return;
    }
    const snapshots = this.engine.snapshots();
    const updates: { sensor: SensorOutput; active: boolean; session?: SessionInfo }[] = [];
    for (const sensor of this.options.sensors) {
      const condition = sensor.config.state;
      if (sensor.config.type === 'button' || !condition) {
        continue;
      }
      const matching = snapshots.filter((snapshot) => snapshot.session !== undefined
        && matchesFilters(sensor.config.filters, this.context(snapshot.session))
        && (!hasMediaConditions(sensor.config.media) || mediaMatches(sensor.config.media, this.factsFor(snapshot.session.media))));
      // "Nothing playing" is on while no matching player is busy; the rest are on while any player meets them.
      const holding = matching.find((snapshot) => stateHolds(condition, snapshot, sensor.config.except));
      updates.push({
        sensor,
        active: condition === 'idle' ? matching.every((snapshot) => stateHolds('idle', snapshot)) : holding !== undefined,
        session: (holding ?? matching[0])?.session,
      });
    }
    // Turn states off before turning others on, so nothing ever sees two states at once.
    for (const { sensor, active, session } of [...updates.filter((u) => !u.active), ...updates.filter((u) => u.active)]) {
      sensor.setActive(active, { session });
    }
  }

  /**
   * Media details for an item, or undefined until they are read. The first request starts the read;
   * the states are refreshed again when it finishes, so a matching sensor turns on a moment later.
   */
  private factsFor(media: SessionInfo['media']): MediaFacts | undefined {
    if (!this.needsFacts || media.live || !media.ratingKey) {
      return undefined;
    }
    const known = this.facts.get(media.ratingKey);
    if (known !== undefined) {
      return known ?? undefined;
    }
    this.facts.set(media.ratingKey, null);
    if (this.facts.size > FACTS_CACHE_SIZE) {
      this.facts.delete(this.facts.keys().next().value!);
    }
    void this.call(() => this.options.getFacts!(media.ratingKey), undefined).then((facts) => {
      if (facts) {
        this.facts.set(media.ratingKey, facts);
        this.options.log.debug('Media details for "%s": %j', markTitle(media.title), facts);
        this.refreshStates();
        const session = this.engine.snapshots().find((s) => s.session?.media.ratingKey === media.ratingKey)?.session;
        if (session) {
          this.explainSensors(session, true);
        }
      }
    });
    return undefined;
  }

  /**
   * Detailed logging: which state sensors this playback counts for, and why not for the others.
   * Logged when an item starts, and again for media conditions once the item's details are read.
   */
  private explainSensors(session: SessionInfo, mediaOnly = false): void {
    const context = this.context(session);
    for (const sensor of this.options.sensors) {
      const config = sensor.config;
      if (config.type === 'button' || (mediaOnly && !hasMediaConditions(config.media))) {
        continue;
      }
      const reason = filterMismatch(config.filters, context, { player: session.playerTitle, product: session.product, library: session.media.librarySectionTitle })
        ?? (hasMediaConditions(config.media) ? mediaMismatch(config.media, this.factsFor(session.media)) : undefined);
      this.options.log.debug('  %s: %s', config.name, reason ? `ignores this playback: ${reason}` : 'follows this playback');
    }
  }

  /** What sensor filters match against, with the chosen players a new player ID is followed as. */
  private context(session: SessionInfo | undefined, media?: SessionInfo['media']): MatchContext {
    const id = session?.playerId;
    const book = this.options.players;
    const known = id ? book?.get(id) : undefined;
    return contextOf(session, media, this.options.server.id, {
      followedAs: id && !this.options.config.ignoredPlayers.includes(id) ? book?.followedAs(id) : undefined,
      playerName: session?.playerTitle ?? known?.name,
      // A webhook carries Plex's local flag but no address; the address learned from the session list
      // settles it when Plex calls a home player remote (Plex in a Docker bridge network).
      home: isHome({ local: session?.local ?? known?.local, address: session?.address ?? known?.address }),
      isVideoLibrary: this.options.isVideoLibrary,
      extras: this.options.config.extras,
    });
  }

  /**
   * Records a player that started playing, with its LAN address from the server's session list.
   * A new Plex ID that matches a chosen app is followed as it (see PlayerBook); one that only looks
   * like a chosen app, and a name that turns out to belong to two devices, are pointed out once.
   */
  private async learnPlayer(session: SessionInfo): Promise<void> {
    const { players: book, log, config } = this.options;
    if (!book) {
      return;
    }
    const listed = session.address ? undefined : await this.call(() => this.options.plex.session(session.playerId, ''), undefined);
    const player: SessionInfo = {
      ...session,
      playerTitle: session.playerTitle ?? listed?.playerTitle,
      product: session.product ?? listed?.product,
      platform: session.platform ?? listed?.platform,
      address: session.address ?? listed?.address,
      local: session.local ?? listed?.local,
    };
    if (this.stopped) {
      return;
    }
    const id = player.playerId;
    const { followed, newlyShared } = book.record(player, this.chosenPlayers, { ignored: config.ignoredPlayers, pinned: this.pinnedApps });
    const label = `${markPlayer(player.playerTitle ?? id)} (${[player.product, id.slice(0, 8)].filter(Boolean).join(', ')})`;
    // What was unknown when play started (the name or whether it is at home) may be known now.
    this.refreshStates();
    if (newlyShared && this.deviceNames.has((player.playerTitle ?? '').trim().toLowerCase())) {
      log.warn('Two devices report the player name %s: it played from one address, then another, then the first again. '
        + 'Both change the lights. To limit it to one, open the plugin settings and choose This one on that device.', markPlayer(player.playerTitle));
    }
    if (followed.length > 0) {
      log.info('%s has a new Plex ID. It has the same name and address as a chosen app, so the sensors follow it. '
        + 'To make this permanent, open the plugin settings and add it to the sensors.', label);
      this.explainSensors(player);
      return;
    }
    if (this.chosenPlayers.size === 0 || this.chosenPlayers.has(id) || this.context(player).followedAs
      || config.ignoredPlayers.includes(id) || this.pointedOut.has(id) || this.onAnyDevice(player)) {
      return;
    }
    const lookalike = [...this.chosenPlayers].some((chosenId) => {
      const known = { ...config.chosenPlayers[chosenId], ...book.get(chosenId) };
      return sameText(known.name, player.playerTitle)
        && (this.pinnedApps.has(chosenId) || !known.product || !player.product || sameText(known.product, player.product));
    });
    if (lookalike) {
      this.pointedOut.add(id);
      log.warn('%s is playing, but no sensor watches it, though a chosen player has the same name. If Plex gave that player '
        + 'a new ID (after reinstalling or signing in to the app again), open the plugin settings and add it to the sensors.', label);
    }
  }

  /** Whether any sensor's devices include this player, by name on the home network. */
  private onAnyDevice(session: SessionInfo): boolean {
    const context = this.context(session);
    return this.options.sensors.some((s) => (s.config.filters.devices ?? []).some((device) => onDevice(device, context)));
  }

  /** Starts the check for players that went away without a stop (see GONE_CHECK_MS) while something plays. */
  private watchGone(): void {
    if (this.goneTimer || this.stopped || !this.engine.snapshots().some((snapshot) => snapshot.activity !== 'idle')) {
      return;
    }
    this.goneTimer = this.options.clock.setTimeout(() => {
      this.goneTimer = undefined;
      void this.checkGone();
    }, this.options.goneCheckMs ?? GONE_CHECK_MS);
  }

  private async checkGone(): Promise<void> {
    // While disconnected, the safety re-sync does this job.
    const playing = this.options.stream.isConnected ? await this.call(() => this.options.plex.playing(), undefined) : undefined;
    if (this.stopped) {
      return;
    }
    if (playing) {
      const live = new Set(playing.map((entry) => entry.clientIdentifier));
      for (const snapshot of this.engine.snapshots()) {
        const id = snapshot.playerId;
        if (snapshot.activity === 'idle' || live.has(id)) {
          this.missing.delete(id);
        } else if (this.missing.delete(id)) {
          this.options.log.debug('%s is no longer in Plex\'s session list and never reported a stop (app closed or connection lost); counting it as stopped.',
            markPlayer(snapshot.session?.playerTitle ?? id));
          this.engine.gone(id);
        } else {
          this.missing.add(id);
        }
      }
    }
    this.watchGone();
  }

  /**
   * A player reported a stop for an item it was never seen playing (its play went unreported) and
   * may have stopped altogether without saying so. Plex's session list settles it now, instead of
   * after two gone-checks. If Plex can't be read, the next gone-check counts it as missing once already.
   */
  private async confirmStopped(playerId: string): Promise<void> {
    if (this.confirming.has(playerId) || this.stopped) {
      return;
    }
    this.confirming.add(playerId);
    const before = this.engine.snapshot(playerId).session?.media.ratingKey;
    try {
      const playing = await this.call(() => this.options.plex.playing(), undefined);
      const now = this.engine.snapshot(playerId);
      if (this.stopped || now.activity === 'idle' || now.session?.media.ratingKey !== before) {
        return;
      }
      if (!playing) {
        this.missing.add(playerId);
      } else if (playing.some((entry) => entry.clientIdentifier === playerId)) {
        this.missing.delete(playerId);
      } else {
        this.options.log.debug('%s is no longer in Plex\'s session list after a stop for another item; counting it as stopped.',
          markPlayer(now.session?.playerTitle ?? playerId));
        this.engine.gone(playerId);
      }
    } catch (error) {
      this.options.log.error('Could not check whether %s still plays: %s', markPlayer(playerId), describe(error));
    } finally {
      this.confirming.delete(playerId);
    }
  }

  private scheduleResync(): void {
    const interval = this.options.config.safetyResyncMs;
    if (interval <= 0 || this.resyncTimer || this.stopped) {
      return;
    }
    const anyActive = this.engine.snapshots().some((snapshot) => snapshot.activity !== 'idle');
    // While idle, the reconnect itself triggers a re-sync; nothing to watch until then.
    if (!anyActive) {
      return;
    }
    this.resyncTimer = this.options.clock.setTimeout(() => {
      this.resyncTimer = undefined;
      void this.resync();
    }, interval);
  }

  private cancelResync(): void {
    if (this.resyncTimer) {
      this.options.clock.clearTimeout(this.resyncTimer);
      this.resyncTimer = undefined;
    }
  }

  private async call<T>(request: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await request();
    } catch (error) {
      this.report(error, 'Plex request failed');
      return fallback;
    }
  }

  private report(error: unknown, context: string): void {
    if (error instanceof PlexHttpError && error.status === 401) {
      if (!this.unauthorized) {
        this.unauthorized = true;
        this.options.log.error('Plex no longer accepts the saved sign-in. Open the plugin settings and sign in again.');
        this.options.onUnauthorized?.();
      }
      return;
    }
    this.options.log.warn('%s: %s', context, describe(error));
  }
}

const sameText = (a?: string, b?: string) => a !== undefined && b !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase();
