import { describe, expect, it } from "vitest";
import createRouteEngine from "../src/RouteEngine.js";

const createImage = (fileId) => ({ fileId, width: 1920, height: 1080 });

const createProjectData = ({ sections, sceneReplay } = {}) => {
  const resources = {
    images: {
      backgroundImage: createImage("background.png"),
      visualImage: createImage("visual.png"),
      spriteBody: createImage("sprite-body.png"),
      spriteFace: createImage("sprite-face.png"),
      speakerSprite: createImage("speaker.png"),
      skippedImage: createImage("skipped.png"),
      destinationImage: createImage("destination.png"),
      replayImage: createImage("replay.png"),
    },
    sounds: {
      themeSound: { fileId: "theme.ogg" },
      layerSound: { fileId: "layer.ogg" },
    },
    transforms: {
      center: { x: 960, y: 540, anchorX: 0.5, anchorY: 0.5 },
    },
    imageGallery: {
      pageSize: 4,
      groups: [
        {
          id: "cg",
          variants: [{ id: "default", imageId: "backgroundImage" }],
        },
      ],
    },
    musicRoom: {
      pageSize: 4,
      tracks: [{ id: "theme", soundId: "themeSound", title: "Theme" }],
    },
  };
  if (sceneReplay) {
    resources.sceneReplay = sceneReplay;
  }

  return {
    screen: { width: 1920, height: 1080 },
    resources,
    story: {
      initialSceneId: "main",
      scenes: {
        main: {
          initialSectionId: "start",
          sections: sections ?? {
            start: {
              lines: [{ id: "line1", actions: {} }],
            },
          },
        },
        memory: {
          initialSectionId: "memoryStart",
          sections: {
            memoryStart: {
              lines: [
                {
                  id: "memory1",
                  actions: {
                    background: { resourceId: "replayImage" },
                  },
                },
              ],
            },
          },
        },
      },
    },
  };
};

const createEngine = ({
  projectData = createProjectData(),
  viewedResourceIds = [],
  saveSlots,
  accountReplayRegistry,
} = {}) => {
  let engine;
  const effects = [];
  const handlePendingEffects = (pendingEffects) => {
    effects.push(...structuredClone(pendingEffects));
    if (pendingEffects.some((effect) => effect.name === "handleLineActions")) {
      engine.handleLineActions();
    }
  };

  const global = {
    accountViewedRegistry: {
      sections: [],
      resources: viewedResourceIds.map((resourceId) => ({ resourceId })),
    },
  };
  if (saveSlots) {
    global.saveSlots = saveSlots;
  }
  if (accountReplayRegistry) {
    global.accountReplayRegistry = accountReplayRegistry;
  }

  engine = createRouteEngine({ handlePendingEffects });
  engine.init({ initialState: { projectData, global } });

  return { effects, engine };
};

const selectViewedResourceIds = (engine) =>
  engine
    .selectSystemState()
    .global.accountViewedRegistry.resources.map(
      (resource) => resource.resourceId,
    );

const selectViewedResourcePersistence = (effects) =>
  effects
    .filter((effect) => effect.name === "applyScopedDataUpdates")
    .flatMap((effect) => effect.payload.updates)
    .filter(
      (update) =>
        update.scope === "account" &&
        update.path === "viewedRegistry" &&
        update.value.resources.length > 0,
    )
    .map((update) => update.value.resources);

const createSingleLineEngine = (actions, options = {}) =>
  createEngine({
    ...options,
    projectData: createProjectData({
      sections: {
        start: {
          lines: [{ id: "line1", actions }],
        },
      },
    }),
  });

describe("RouteEngine viewed presentation resources", () => {
  it("unlocks a gallery image when the player reaches a line that shows it", () => {
    const { effects, engine } = createSingleLineEngine({
      background: { resourceId: "backgroundImage" },
    });

    expect(selectViewedResourceIds(engine)).toEqual(["backgroundImage"]);
    expect(engine.selectImageGallery().pageGroups[0]).toMatchObject({
      groupId: "cg",
      locked: false,
    });
    expect(selectViewedResourcePersistence(effects)).toEqual([
      [{ resourceId: "backgroundImage" }],
    ]);
  });

  it("records visuals, character sprites, speaker sprites and BGM together", () => {
    const { effects, engine } = createSingleLineEngine({
      visual: {
        items: [{ id: "cg", resourceId: "visualImage", transformId: "center" }],
      },
      character: {
        items: [
          {
            id: "hero",
            transformId: "center",
            sprites: [
              { id: "body", resourceId: "spriteBody" },
              { id: "face", resourceId: "spriteFace" },
            ],
          },
        ],
      },
      dialogue: {
        content: [{ text: "Hello" }],
        character: {
          sprite: {
            transformId: "center",
            items: [{ id: "speaker", resourceId: "speakerSprite" }],
          },
        },
      },
      bgm: {
        sounds: [{ resourceId: "themeSound" }, { resourceId: "layerSound" }],
      },
    });

    expect(new Set(selectViewedResourceIds(engine))).toEqual(
      new Set([
        "visualImage",
        "spriteBody",
        "spriteFace",
        "speakerSprite",
        "themeSound",
        "layerSound",
      ]),
    );
    expect(selectViewedResourcePersistence(effects)).toHaveLength(1);
    expect(engine.selectMusicRoom().pageTracks[0]).toMatchObject({
      trackId: "theme",
      locked: false,
    });
  });

  it("records a single-sound BGM", () => {
    const { engine } = createSingleLineEngine({
      bgm: { resourceId: "themeSound" },
    });

    expect(selectViewedResourceIds(engine)).toEqual(["themeSound"]);
    expect(engine.selectMusicRoom().pageTracks[0].locked).toBe(false);
  });

  it("does not record or persist resources that are already viewed", () => {
    const { effects, engine } = createSingleLineEngine(
      { background: { resourceId: "backgroundImage" } },
      { viewedResourceIds: ["backgroundImage"] },
    );

    expect(selectViewedResourceIds(engine)).toEqual(["backgroundImage"]);
    expect(selectViewedResourcePersistence(effects)).toEqual([]);
  });

  it("records resources carried from earlier lines of the section on a jump", () => {
    const { engine } = createEngine({
      projectData: createProjectData({
        sections: {
          start: {
            lines: [
              { id: "line1", actions: {} },
              {
                id: "line2",
                actions: { background: { resourceId: "backgroundImage" } },
              },
              { id: "line3", actions: {} },
            ],
          },
        },
      }),
    });
    expect(selectViewedResourceIds(engine)).toEqual([]);

    engine.handleActions({ jumpToLine: { lineId: "line3" } });

    expect(selectViewedResourceIds(engine)).toEqual(["backgroundImage"]);
  });

  it("does not record a line that navigates away in its own actions", () => {
    const { engine } = createEngine({
      projectData: createProjectData({
        sections: {
          start: {
            lines: [
              {
                id: "line1",
                actions: {
                  background: { resourceId: "skippedImage" },
                  sectionTransition: { sectionId: "destination" },
                },
              },
            ],
          },
          destination: {
            lines: [
              {
                id: "destination1",
                actions: {
                  background: { resourceId: "destinationImage" },
                },
              },
            ],
          },
        },
      }),
    });

    expect(engine.selectSystemState().contexts.at(-1).pointers.read).toEqual(
      expect.objectContaining({ lineId: "destination1" }),
    );
    expect(selectViewedResourceIds(engine)).toEqual(["destinationImage"]);
  });

  it("does not record lines reached during a scene replay", () => {
    const { effects, engine } = createEngine({
      projectData: createProjectData({
        sceneReplay: {
          pageSize: 4,
          replays: [
            {
              sceneId: "memory",
              title: "Memory",
              thumbnailImageId: "replayImage",
            },
          ],
        },
      }),
      accountReplayRegistry: { sceneIds: ["memory"] },
    });
    effects.length = 0;

    engine.handleActions({ startSceneReplay: { sceneId: "memory" } });

    expect(engine.selectIsSceneReplayActive()).toBe(true);
    expect(engine.selectSystemState().contexts.at(-1).pointers.read).toEqual(
      expect.objectContaining({ lineId: "memory1" }),
    );
    expect(selectViewedResourceIds(engine)).toEqual([]);
    expect(selectViewedResourcePersistence(effects)).toEqual([]);
  });

  it("does not record the line a loaded save lands on", () => {
    const projectData = createProjectData({
      sections: {
        start: {
          lines: [
            { id: "line1", actions: {} },
            {
              id: "line2",
              actions: { background: { resourceId: "backgroundImage" } },
            },
          ],
        },
      },
    });
    const saved = createEngine({ projectData }).engine;
    saved.handleActions({ jumpToLine: { lineId: "line2" } });
    saved.handleActions({
      saveSlot: { slotId: 1, savedAt: 1700000000000 },
    });

    const { effects, engine } = createEngine({
      projectData,
      saveSlots: saved.selectSystemState().global.saveSlots,
    });
    effects.length = 0;

    engine.handleActions({ loadSlot: { slotId: 1 } });

    expect(engine.selectSystemState().contexts.at(-1).pointers.read).toEqual(
      expect.objectContaining({ lineId: "line2" }),
    );
    expect(selectViewedResourceIds(engine)).toEqual([]);
    expect(selectViewedResourcePersistence(effects)).toEqual([]);
  });
});
