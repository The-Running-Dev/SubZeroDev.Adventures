import type {
  ActionParams,
  CampaignCatalog,
  PlayerView,
  SaveHandle,
  Scene,
  SessionActionResult,
  SessionHandle,
  SessionStore,
  StringTable,
} from "@the-running-dev/game-engine";

export interface PlayAction {
  readonly id: string;
  readonly label: string;
  /** The string keys `label` and `reason` were resolved from, for presentation-only localization. */
  readonly labelKey?: string;
  readonly available: boolean;
  readonly reason?: string;
  readonly reasonKey?: string;
}

export interface PlayState {
  readonly sessionId: string;
  readonly scene: Scene;
  readonly strings: StringTable;
  readonly view: PlayerView;
  readonly actions: readonly PlayAction[];
}

/** The public demo always renders the player projection and has no profile surface. */
export interface BrowserSessionConfig {
  readonly campaignId: string;
  readonly seed?: string;
}

export class BrowserClient {
  private readonly store: SessionStore;

  constructor(store: SessionStore) {
    this.store = store;
  }

  listCampaigns(): Promise<CampaignCatalog> {
    return this.store.listCampaigns();
  }

  async createSession(config: BrowserSessionConfig): Promise<PlayState> {
    return this.read(
      await this.store.createSession({
        campaignId: config.campaignId,
        ...(config.seed === undefined ? {} : { seed: config.seed }),
        audience: "player",
      }),
    );
  }

  async start(campaignId: string): Promise<PlayState> {
    return this.createSession({ campaignId });
  }

  async resumeSession(sessionId: string): Promise<PlayState> {
    const scene = await this.store.resumeSession(sessionId);
    return this.read({ sessionId, scene });
  }

  getScene(sessionId: string): Promise<Scene> {
    return this.store.getScene(sessionId);
  }

  getView(sessionId: string): Promise<PlayerView> {
    return this.store.getView(sessionId);
  }

  getStrings(sessionId: string): Promise<StringTable> {
    return this.store.getStrings(sessionId);
  }

  previewAction(
    sessionId: string,
    actionId: string,
    params?: ActionParams,
  ): Promise<SessionActionResult> {
    return this.store.previewAction(sessionId, actionId, params);
  }

  submitAction(
    sessionId: string,
    actionId: string,
    params?: ActionParams,
  ): Promise<SessionActionResult> {
    return this.store.submitAction(sessionId, actionId, params);
  }

  async submit(
    state: PlayState,
    actionId: string,
    params?: ActionParams,
  ): Promise<{ state: PlayState; result: SessionActionResult }> {
    const result = await this.submitAction(state.sessionId, actionId, params);
    return {
      state: await this.read(
        { sessionId: state.sessionId, scene: result.scene ?? state.scene },
        state.strings,
      ),
      result,
    };
  }

  async preview(
    state: PlayState,
    actionId: string,
    params?: ActionParams,
  ): Promise<Scene | undefined> {
    return (await this.previewAction(state.sessionId, actionId, params)).scene;
  }

  saveGame(sessionId: string): Promise<SaveHandle> {
    return this.store.saveGame(sessionId);
  }

  save(sessionId: string): Promise<SaveHandle> {
    return this.saveGame(sessionId);
  }

  async loadGame(saveId: string): Promise<PlayState> {
    return this.read(await this.store.loadGame(saveId));
  }

  load(saveId: string): Promise<PlayState> {
    return this.loadGame(saveId);
  }

  /**
   * Every handle already carries its scene, and a session's string table is its campaign's
   * and never changes, so a turn only reads the view. Each request here counts against the
   * edge's per-caller budget (Platform's game-edge, 60 a minute), and a turn that also
   * refetched the scene and strings spent most of it: steady play hit `429` within about a
   * dozen turns and surfaced as "That action could not be completed".
   */
  private async read(
    handle: SessionHandle,
    knownStrings?: StringTable,
  ): Promise<PlayState> {
    const { scene } = handle;
    const [view, strings] = await Promise.all([
      this.store.getView(handle.sessionId),
      knownStrings ?? this.store.getStrings(handle.sessionId),
    ]);
    return {
      sessionId: handle.sessionId,
      scene,
      view,
      strings,
      actions: scene.actions.map((action) => ({
        id: action.id,
        label: strings[action.labelKey] ?? "Unavailable action",
        labelKey: action.labelKey,
        available: action.available,
        ...(action.reasonKey === undefined
          ? {}
          : {
              reasonKey: action.reasonKey,
              reason:
                strings[action.reasonKey] ?? "This action is not available.",
            }),
      })),
    };
  }
}
