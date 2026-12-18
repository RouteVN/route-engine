import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import createRouteEngine from "../src/RouteEngine.js";
import { constructPresentationState } from "../src/stores/constructPresentationState.js";
import { constructRenderState } from "../src/stores/constructRenderState.js";

// The geometry cases run the real renderer parser (no mocks; only the
// browser-only Worker constructor is stubbed so the browser bundle imports
// under Node), because the claim is about the pixels a resource ends up with.
vi.stubGlobal("Worker", class {});
afterAll(() => vi.unstubAllGlobals());

const SCREEN = { width: 1920, height: 1080 };

const findElement = (elements, id) => {
  const pending = [...elements];

  while (pending.length > 0) {
    const element = pending.shift();
    if (element?.id === id) {
      return element;
    }
    pending.push(...(element?.children ?? []));
  }

  return undefined;
};

const spritesheet = (fileId, width, height) => ({
  fileId,
  width,
  height,
  jsonData: { frames: {} },
  animations: { idle: { frames: [0, 1] } },
});

// Each `*Large` resource is the art of its stage-sized counterpart at twice
// the size, as an author would upload it without resizing it first. `scales`
// sets scaleX and scaleY on resources by collection and id.
const createResources = ({
  scales = {},
  characters = {},
  layouts = {},
} = {}) => {
  const resources = {
    animations: {},
    characters,
    colors: {},
    controls: {},
    fonts: {},
    images: {
      photo: { fileId: "photo.png", width: 553, height: 865 },
      photoLarge: { fileId: "photo-large.png", width: 1106, height: 1730 },
    },
    layouts,
    sectionTransitions: {},
    sounds: {},
    sprites: {},
    spritesheets: {
      blink: spritesheet("blink.png", 553, 865),
      blinkLarge: spritesheet("blink-large.png", 1106, 1730),
    },
    textStyles: {},
    transforms: {
      stageLeft: {
        x: 620,
        y: 1040,
        anchorX: 0.5,
        anchorY: 1,
        rotation: 0,
        scaleX: 0.75,
        scaleY: 0.75,
      },
    },
    variables: {},
    videos: {
      clip: { fileId: "clip.mp4", width: 553, height: 865 },
      clipLarge: { fileId: "clip-large.mp4", width: 1106, height: 1730 },
    },
  };

  for (const [collection, items] of Object.entries(scales)) {
    for (const [id, scale] of Object.entries(items)) {
      Object.assign(resources[collection][id], scale);
    }
  }

  return resources;
};

const HALF = { scaleX: 0.5, scaleY: 0.5 };

const renderLines = (lines, options) =>
  constructRenderState({
    presentationState: constructPresentationState(lines),
    resources: createResources(options),
    screen: SCREEN,
  });

const getSize = (element) => ({
  width: element.width,
  height: element.height,
});

const showBackground = (resourceId) => [{ background: { resourceId } }];

const showVisual = (item) => [
  { visual: { items: [{ id: "shown", transformId: "stageLeft", ...item }] } },
];

const showCharacter = (sprites) => [
  {
    character: {
      items: [{ id: "lead", transformId: "stageLeft", sprites }],
    },
  },
];

const showDialogueSprite = (sprite) => [
  {
    dialogue: {
      character: { sprite: { transformId: "stageLeft", ...sprite } },
      content: [{ text: "Hello" }],
    },
  },
];

const showLayoutVisual = () => [
  { visual: { items: [{ id: "shown", resourceId: "panel" }] } },
];

const STAGE_SIZE = { width: 553, height: 865 };

describe("constructRenderState media resource scale", () => {
  it.each([
    ["an image", "images", "photoLarge", "bg-cg-background-sprite"],
    ["a video", "videos", "clipLarge", "bg-cg-background-video"],
    [
      "a spritesheet",
      "spritesheets",
      "blinkLarge",
      "bg-cg-background-spritesheet-animation",
    ],
  ])(
    "draws %s background at its scaled size",
    (_label, collection, resourceId, elementId) => {
      const renderState = renderLines(showBackground(resourceId), {
        scales: { [collection]: { [resourceId]: HALF } },
      });

      const background = findElement(renderState.elements, elementId);
      expect(getSize(background)).toEqual(STAGE_SIZE);
      expect(background).toMatchObject({ scaleX: 1, scaleY: 1 });
    },
  );

  it.each([
    ["an image", "images", "photoLarge"],
    ["a video", "videos", "clipLarge"],
    ["a spritesheet", "spritesheets", "blinkLarge"],
  ])(
    "draws %s visual at its scaled size and keeps the transform scale on it",
    (_label, collection, resourceId) => {
      const renderState = renderLines(showVisual({ resourceId }), {
        scales: { [collection]: { [resourceId]: HALF } },
      });

      const visual = findElement(renderState.elements, "visual-shown");
      expect(getSize(visual)).toEqual(STAGE_SIZE);
      expect(visual).toMatchObject({ scaleX: 0.75, scaleY: 0.75 });
    },
  );

  it.each([
    [
      "background",
      {
        background: {
          resourceId: "photoLarge",
          animations: { resourceId: "grow" },
        },
      },
      "bg-cg-background-sprite",
    ],
    [
      "visual",
      {
        visual: {
          items: [
            {
              id: "shown",
              transformId: "stageLeft",
              resourceId: "photoLarge",
              animations: { resourceId: "grow" },
            },
          ],
        },
      },
      "visual-shown",
    ],
  ])(
    "keeps a %s at its scaled size under a scale animation, which tweens the element's own scale",
    (_kind, line, elementId) => {
      const resources = createResources({
        scales: { images: { photoLarge: HALF } },
      });
      const grow = {
        initialValue: 1,
        keyframes: [{ duration: 500, value: 2 }],
      };
      resources.animations.grow = {
        type: "update",
        tween: { scaleX: grow, scaleY: grow },
      };

      const renderState = constructRenderState({
        presentationState: constructPresentationState([line]),
        currentLineActions: line,
        resources,
        screen: SCREEN,
        isLineCompleted: false,
      });

      expect(getSize(findElement(renderState.elements, elementId))).toEqual(
        STAGE_SIZE,
      );
      expect(renderState.animations).toEqual([
        expect.objectContaining({
          targetId: elementId,
          type: "update",
          tween: { scaleX: grow, scaleY: grow },
        }),
      ]);
    },
  );

  it("keeps a spritesheet visual's own size over the spritesheet's scaled size", () => {
    const renderState = renderLines(
      showVisual({ resourceId: "blinkLarge", width: 300, height: 400 }),
      { scales: { spritesheets: { blinkLarge: HALF } } },
    );

    expect(getSize(findElement(renderState.elements, "visual-shown"))).toEqual({
      width: 300,
      height: 400,
    });
  });

  it("scales each axis on its own and passes fractional sizes through unrounded", () => {
    const renderState = renderLines(showVisual({ resourceId: "photo" }), {
      scales: { images: { photo: { scaleX: 0.5 } } },
    });

    expect(getSize(findElement(renderState.elements, "visual-shown"))).toEqual({
      width: 276.5,
      height: 865,
    });
  });

  it("scales a character's image and spritesheet layers by their own resource scale", () => {
    const renderState = renderLines(
      showCharacter([
        { id: "body", resourceId: "photoLarge" },
        { id: "face", resourceId: "photo" },
        { id: "blink", resourceId: "blinkLarge" },
      ]),
      {
        scales: {
          images: { photoLarge: HALF },
          spritesheets: { blinkLarge: HALF },
        },
      },
    );

    const container = findElement(
      renderState.elements,
      "character-container-lead",
    );
    expect(container).toMatchObject({ scaleX: 0.75, scaleY: 0.75 });
    expect(container.children.map(getSize)).toEqual([
      STAGE_SIZE,
      STAGE_SIZE,
      STAGE_SIZE,
    ]);
  });

  it("multiplies a sprite layer's resource scale with its character's scale", () => {
    const renderState = renderLines(
      showCharacter([
        { id: "body", resourceId: "photoLarge" },
        { id: "blink", resourceId: "blinkLarge" },
      ]),
      {
        characters: { lead: { name: "Lead", scaleX: 0.5, scaleY: 0.25 } },
        scales: {
          images: { photoLarge: { scaleX: 0.5, scaleY: 2 } },
          spritesheets: { blinkLarge: { scaleX: 0.5, scaleY: 2 } },
        },
      },
    );

    expect(
      findElement(
        renderState.elements,
        "character-container-lead",
      ).children.map(getSize),
    ).toEqual([
      { width: 276.5, height: 865 },
      { width: 276.5, height: 865 },
    ]);
  });

  it("scales a dialogue sprite group's layers by their resource scale, with or without a character", () => {
    const sprite = {
      items: [
        { id: "body", resourceId: "photoLarge" },
        { id: "blink", resourceId: "blinkLarge" },
      ],
    };
    const scales = {
      images: { photoLarge: HALF },
      spritesheets: { blinkLarge: HALF },
    };
    const getLayerSizes = (renderState) =>
      findElement(
        renderState.elements,
        "dialogue-character-sprite",
      ).children.map(getSize);

    expect(
      getLayerSizes(renderLines(showDialogueSprite(sprite), { scales })),
    ).toEqual([STAGE_SIZE, STAGE_SIZE]);
    expect(
      getLayerSizes(
        renderLines(showDialogueSprite({ ...sprite, characterId: "lead" }), {
          scales,
          characters: { lead: { name: "Lead", scaleX: 2, scaleY: 2 } },
        }),
      ),
    ).toEqual([
      { width: 1106, height: 1730 },
      { width: 1106, height: 1730 },
    ]);
  });

  it("gives a layout sprite without a size of its own its image's scaled size", () => {
    const renderState = renderLines(showLayoutVisual(), {
      scales: { images: { photoLarge: HALF } },
      layouts: {
        panel: {
          elements: [
            { id: "unsized", type: "sprite", imageId: "photoLarge" },
            {
              id: "sized",
              type: "sprite",
              imageId: "photoLarge",
              width: 300,
              height: 400,
            },
            { id: "wide", type: "sprite", imageId: "photoLarge", width: 300 },
          ],
        },
      },
    });

    expect(
      ["unsized", "sized", "wide"].map((id) =>
        getSize(
          findElement(renderState.elements, `@layout/visual-shown--${id}`),
        ),
      ),
    ).toEqual([
      STAGE_SIZE,
      { width: 300, height: 400 },
      { width: 300, height: 865 },
    ]);
  });

  it.each([
    ["no scale", {}],
    [
      "a scale of 1",
      {
        images: { photoLarge: { scaleX: 1, scaleY: 1 } },
        videos: { clipLarge: { scaleX: 1, scaleY: 1 } },
        spritesheets: { blinkLarge: { scaleX: 1, scaleY: 1 } },
      },
    ],
    [
      "a scale on other resources",
      {
        images: { photo: HALF },
        videos: { clip: HALF },
        spritesheets: { blink: HALF },
      },
    ],
  ])("renders the authored sizes with %s", (_label, scales) => {
    const lines = [
      {
        background: { resourceId: "clipLarge" },
        visual: {
          items: [
            { id: "image", transformId: "stageLeft", resourceId: "photoLarge" },
            { id: "sheet", transformId: "stageLeft", resourceId: "blinkLarge" },
          ],
        },
        character: {
          items: [
            {
              id: "lead",
              transformId: "stageLeft",
              sprites: [
                { id: "body", resourceId: "photoLarge" },
                { id: "blink", resourceId: "blinkLarge" },
              ],
            },
          ],
        },
      },
    ];

    const renderState = renderLines(lines, { scales });

    expect(
      [
        "bg-cg-background-video",
        "visual-image",
        "visual-sheet",
        "character-container-lead-body",
        "character-container-lead-blink",
      ].map((id) => getSize(findElement(renderState.elements, id))),
    ).toEqual(Array(5).fill({ width: 1106, height: 1730 }));
    expect(renderState).toEqual(renderLines(lines));
  });

  it.each([
    ["scaleX", 0, "Image"],
    ["scaleY", -0.5, "Image"],
    ["scaleX", Number.NaN, "Video"],
    ["scaleY", Number.POSITIVE_INFINITY, "Video"],
    ["scaleX", "0.5", "Spritesheet"],
    ["scaleY", null, "Spritesheet"],
  ])(
    "rejects a %s of %s on an %s resource wherever it is drawn",
    (field, value, kind) => {
      const [collection, resourceId] = {
        Image: ["images", "photoLarge"],
        Video: ["videos", "clipLarge"],
        Spritesheet: ["spritesheets", "blinkLarge"],
      }[kind];
      const options = {
        scales: { [collection]: { [resourceId]: { [field]: value } } },
      };
      const expectedError = `${kind} "${resourceId}" ${field} must be a finite number greater than 0`;

      expect(() => renderLines(showBackground(resourceId), options)).toThrow(
        expectedError,
      );
      expect(() => renderLines(showVisual({ resourceId }), options)).toThrow(
        expectedError,
      );
      if (kind !== "Video") {
        expect(() =>
          renderLines(showCharacter([{ id: "body", resourceId }]), options),
        ).toThrow(expectedError);
      }
    },
  );

  it("ignores an invalid scale where the element sets its own size", () => {
    expect(
      getSize(
        findElement(
          renderLines(showLayoutVisual(), {
            scales: { images: { photoLarge: { scaleX: 0 } } },
            layouts: {
              panel: {
                elements: [
                  {
                    id: "sized",
                    type: "sprite",
                    imageId: "photoLarge",
                    width: 300,
                    height: 400,
                  },
                ],
              },
            },
          }).elements,
          "@layout/visual-shown--sized",
        ),
      ),
    ).toEqual({ width: 300, height: 400 });
    expect(
      getSize(
        findElement(
          renderLines(
            showVisual({ resourceId: "blinkLarge", width: 300, height: 400 }),
            { scales: { spritesheets: { blinkLarge: { scaleY: -1 } } } },
          ).elements,
          "visual-shown",
        ),
      ),
    ).toEqual({ width: 300, height: 400 });
  });

  it("rejects an invalid image scale on a layout sprite without a size of its own", () => {
    expect(() =>
      renderLines(showLayoutVisual(), {
        scales: { images: { photoLarge: { scaleX: 0 } } },
        layouts: {
          panel: {
            elements: [
              { id: "unsized", type: "sprite", imageId: "photoLarge" },
            ],
          },
        },
      }),
    ).toThrow(
      'Image "photoLarge" scaleX must be a finite number greater than 0',
    );
  });
});

describe("media resource scale composed with a transform in the renderer", () => {
  let parseContainer;

  beforeAll(async () => {
    const {
      containerPlugin,
      spritePlugin,
      spritesheetAnimationPlugin,
      videoPlugin,
    } = await import("route-graphics");
    const parserPlugins = [
      containerPlugin,
      spritePlugin,
      spritesheetAnimationPlugin,
      videoPlugin,
    ];
    parseContainer = (state) =>
      containerPlugin.parse({ state: structuredClone(state), parserPlugins });
  });

  // The box the renderer computes for an element, in rendered pixels.
  const getGeometry = (element) => {
    const [parsed] = parseContainer({
      id: "root",
      type: "container",
      x: 0,
      y: 0,
      children: [element],
    }).children;
    const { x, y, width, height } = parsed;
    return { x, y, width, height };
  };

  const renderVisual = (item, scales) =>
    findElement(
      renderLines(showVisual(item), { scales }).elements,
      "visual-shown",
    );

  it.each([
    ["an image", "images", "photo"],
    ["a video", "videos", "clip"],
    ["a spritesheet", "spritesheets", "blink"],
  ])(
    "draws %s uploaded at twice the size like the stage-sized one under the same transform",
    (_label, collection, resourceId) => {
      const largeId = `${resourceId}Large`;
      const stageSized = renderVisual({ resourceId });
      const oversized = renderVisual(
        { resourceId: largeId },
        { [collection]: { [largeId]: HALF } },
      );

      expect(getGeometry(oversized)).toEqual(getGeometry(stageSized));
      expect(getGeometry(oversized)).toEqual({
        x: 413,
        y: 391,
        width: 415,
        height: 649,
      });
    },
  );

  it.each([
    ["an image", "images", "photo"],
    ["a video", "videos", "clip"],
    ["a spritesheet", "spritesheets", "blink"],
  ])(
    "composes %s with an item scale override the way the override alone scales the stage-sized one",
    (_label, collection, resourceId) => {
      const override = { scaleX: 1.2, scaleY: 0.4, flipX: true };
      const largeId = `${resourceId}Large`;
      const stageSized = renderVisual({ resourceId, ...override });
      const oversized = renderVisual(
        { resourceId: largeId, ...override },
        { [collection]: { [largeId]: HALF } },
      );

      expect(oversized).toMatchObject({ scaleX: -1.2, scaleY: 0.4 });
      expect(getGeometry(oversized)).toEqual(getGeometry(stageSized));
    },
  );

  it("rounds once, after the transform scale, for a fractional resource size", () => {
    // 553 x 0.5 x 0.75 = 207.375. Rounding the resource size first would give
    // 277 x 0.75 = 207.75, one pixel off.
    const scaled = renderVisual(
      { resourceId: "photo" },
      { images: { photo: HALF } },
    );
    const exact = renderVisual({
      resourceId: "photo",
      scaleX: 0.375,
      scaleY: 0.375,
    });

    expect(getGeometry(scaled)).toEqual(getGeometry(exact));
    expect(getGeometry(scaled)).toMatchObject({ width: 207, height: 324 });
  });
});

describe("RouteEngine media resource scale", () => {
  const createProjectData = (scale) => {
    const resources = createResources();
    Object.assign(resources.images.photoLarge, scale);
    return {
      screen: SCREEN,
      resources,
      story: {
        initialSceneId: "scene1",
        scenes: {
          scene1: {
            initialSectionId: "section1",
            sections: {
              section1: {
                lines: [
                  {
                    id: "line1",
                    actions: { background: { resourceId: "photoLarge" } },
                  },
                ],
              },
            },
          },
        },
      },
    };
  };

  const getBackgroundSize = (engine) =>
    getSize(
      findElement(
        engine.selectRenderState().elements,
        "bg-cg-background-sprite",
      ),
    );

  it("renders a background at its resource scale and follows a project data update", () => {
    const engine = createRouteEngine({ handlePendingEffects: () => {} });
    engine.init({
      initialState: { projectData: createProjectData(HALF) },
    });

    expect(getBackgroundSize(engine)).toEqual(STAGE_SIZE);

    engine.handleActions({
      updateProjectData: {
        projectData: createProjectData({ scaleX: 0.25, scaleY: 0.5 }),
      },
    });

    expect(getBackgroundSize(engine)).toEqual({ width: 276.5, height: 865 });

    engine.handleActions({
      updateProjectData: { projectData: createProjectData({}) },
    });

    expect(getBackgroundSize(engine)).toEqual({ width: 1106, height: 1730 });
  });
});
