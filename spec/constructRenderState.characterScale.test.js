import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import createRouteEngine from "../src/RouteEngine.js";
import { constructPresentationState } from "../src/stores/constructPresentationState.js";
import { constructRenderState } from "../src/stores/constructRenderState.js";

// The geometry cases run the real renderer parser (no mocks; only the
// browser-only Worker constructor is stubbed so the browser bundle imports
// under Node), because the claim is about the pixels a character ends up with.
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

// `body` is drawn at stage size. `bodyLarge` is the same art at twice the
// size, as an author would upload it without resizing it first.
const createResources = (characters = {}) => ({
  animations: {},
  characters,
  colors: {},
  controls: {},
  fonts: {},
  images: {
    body: { fileId: "body.png", width: 553, height: 865 },
    bodyLarge: { fileId: "body-large.png", width: 1106, height: 1730 },
    face: { fileId: "face.png", width: 1106, height: 1730 },
  },
  layouts: {},
  sectionTransitions: {},
  sounds: {},
  sprites: {},
  spritesheets: {
    blink: {
      fileId: "blink.png",
      width: 1106,
      height: 1730,
      jsonData: { frames: {} },
      animations: { idle: { frames: [0, 1] } },
    },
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
      originX: 10,
      originY: 20,
    },
  },
  variables: {},
  videos: {},
});

const renderLines = (lines, characters) =>
  constructRenderState({
    presentationState: constructPresentationState(lines),
    resources: createResources(characters),
    screen: SCREEN,
  });

const showCharacter = (item) => [{ character: { items: [item] } }];

const getSize = (element) => ({
  width: element.width,
  height: element.height,
});

describe("constructRenderState character scale", () => {
  it("sizes the sprite layers and leaves the transform scale on the container", () => {
    const renderState = renderLines(
      showCharacter({
        id: "tall",
        transformId: "stageLeft",
        sprites: [
          { id: "body", resourceId: "bodyLarge" },
          { id: "face", resourceId: "face" },
          { id: "blink", resourceId: "blink" },
        ],
      }),
      { tall: { name: "Tall", scaleX: 0.5, scaleY: 0.5 } },
    );

    const container = findElement(
      renderState.elements,
      "character-container-tall",
    );
    expect(container).toMatchObject({
      x: 620,
      y: 1040,
      anchorX: 0.5,
      anchorY: 1,
      scaleX: 0.75,
      scaleY: 0.75,
      originX: 10,
      originY: 20,
    });
    expect(container.children.map(({ type }) => type)).toEqual([
      "sprite",
      "sprite",
      "spritesheet-animation",
    ]);
    expect(container.children.map(getSize)).toEqual([
      { width: 553, height: 865 },
      { width: 553, height: 865 },
      { width: 553, height: 865 },
    ]);
  });

  it("scales each axis on its own and passes fractional sizes through unrounded", () => {
    const renderState = renderLines(
      showCharacter({
        id: "lead",
        transformId: "stageLeft",
        sprites: [{ id: "body", resourceId: "body" }],
      }),
      { lead: { name: "Lead", scaleX: 0.5 } },
    );

    expect(
      getSize(
        findElement(renderState.elements, "character-container-lead-body"),
      ),
    ).toEqual({ width: 276.5, height: 865 });
  });

  it("multiplies with an item scale override and keeps a flip on the container", () => {
    const renderState = renderLines(
      showCharacter({
        id: "tall",
        transformId: "stageLeft",
        scaleX: 0.6,
        flipX: true,
        sprites: [{ id: "body", resourceId: "bodyLarge" }],
      }),
      { tall: { name: "Tall", scaleX: 0.5, scaleY: 0.5 } },
    );

    const container = findElement(
      renderState.elements,
      "character-container-tall",
    );
    expect(container).toMatchObject({ scaleX: -0.6, scaleY: 0.75 });
    expect(getSize(container.children[0])).toEqual({
      width: 553,
      height: 865,
    });
  });

  it("keeps the character scale when a later line patches only the transform", () => {
    const renderState = renderLines(
      [
        {
          character: {
            items: [
              {
                id: "tall",
                transformId: "stageLeft",
                sprites: [{ id: "body", resourceId: "bodyLarge" }],
              },
            ],
          },
        },
        { character: { items: [{ id: "tall", x: 1300, scaleY: 0.4 }] } },
      ],
      { tall: { name: "Tall", scaleX: 0.5, scaleY: 0.5 } },
    );

    const container = findElement(
      renderState.elements,
      "character-container-tall",
    );
    expect(container).toMatchObject({ x: 1300, scaleX: 0.75, scaleY: 0.4 });
    expect(getSize(container.children[0])).toEqual({
      width: 553,
      height: 865,
    });
  });

  it("scales every item that shares a duplicated character id", () => {
    const item = {
      id: "tall",
      transformId: "stageLeft",
      sprites: [{ id: "body", resourceId: "bodyLarge" }],
    };
    const renderState = renderLines(
      [{ character: { items: [item, { ...item, x: 1300 }] } }],
      { tall: { name: "Tall", scaleX: 0.5, scaleY: 0.5 } },
    );

    const containers = findElement(
      renderState.elements,
      "story",
    ).children.filter(({ id }) => id.startsWith("character-container-tall"));
    expect(containers).toHaveLength(2);
    expect(containers.map(({ children }) => getSize(children[0]))).toEqual([
      { width: 553, height: 865 },
      { width: 553, height: 865 },
    ]);
  });

  it.each([
    ["no character resources", {}],
    ["a character without a scale", { tall: { name: "Tall" } }],
    ["a scale of 1", { tall: { name: "Tall", scaleX: 1, scaleY: 1 } }],
    [
      "a scale on another character",
      { other: { name: "Other", scaleX: 0.5, scaleY: 0.5 } },
    ],
  ])("renders the authored sizes with %s", (_label, characters) => {
    const lines = showCharacter({
      id: "tall",
      transformId: "stageLeft",
      sprites: [
        { id: "body", resourceId: "bodyLarge" },
        { id: "blink", resourceId: "blink" },
      ],
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      expect(renderLines(lines, characters)).toEqual(
        constructRenderState({
          presentationState: constructPresentationState(lines),
          resources: { ...createResources(), characters: undefined },
          screen: SCREEN,
        }),
      );
      // An item id that names no character resource is ordinary.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["scaleX", 0],
    ["scaleX", -0.5],
    ["scaleY", Number.NaN],
    ["scaleY", Number.POSITIVE_INFINITY],
    ["scaleX", "0.5"],
    ["scaleY", null],
  ])("rejects a character %s of %s", (field, value) => {
    const characters = { tall: { name: "Tall", [field]: value } };
    const expectedError = `Character "tall" ${field} must be a finite number greater than 0`;

    expect(() =>
      renderLines(
        showCharacter({
          id: "tall",
          transformId: "stageLeft",
          sprites: [{ id: "body", resourceId: "bodyLarge" }],
        }),
        characters,
      ),
    ).toThrow(expectedError);
    expect(() =>
      renderLines(
        [
          {
            dialogue: {
              character: {
                sprite: {
                  characterId: "tall",
                  transformId: "stageLeft",
                  items: [{ id: "body", resourceId: "bodyLarge" }],
                },
              },
              content: [{ text: "Hello" }],
            },
          },
        ],
        characters,
      ),
    ).toThrow(expectedError);
  });
});

describe("constructRenderState dialogue sprite character scale", () => {
  const characters = {
    tall: { name: "Tall", scaleX: 0.5, scaleY: 0.5 },
    lead: { name: "Lead", scaleX: 3, scaleY: 3 },
  };
  const createSprite = (sprite = {}) => ({
    transformId: "stageLeft",
    items: [
      { id: "body", resourceId: "bodyLarge" },
      { id: "blink", resourceId: "blink" },
    ],
    ...sprite,
  });
  const getLayerSizes = (renderState) =>
    findElement(renderState.elements, "dialogue-character-sprite").children.map(
      getSize,
    );

  it("scales the layers by the character the sprite group names", () => {
    const renderState = renderLines(
      [
        {
          dialogue: {
            characterId: "lead",
            character: { sprite: createSprite({ characterId: "tall" }) },
            content: [{ text: "Hello" }],
          },
        },
      ],
      characters,
    );

    expect(
      findElement(renderState.elements, "dialogue-character-sprite"),
    ).toMatchObject({ scaleX: 0.75, scaleY: 0.75 });
    expect(getLayerSizes(renderState)).toEqual([
      { width: 553, height: 865 },
      { width: 553, height: 865 },
    ]);
  });

  it("keeps the named character's scale after the speaker changes", () => {
    const presentationState = constructPresentationState([
      {
        dialogue: {
          characterId: "tall",
          persistSprite: true,
          character: { sprite: createSprite({ characterId: "tall" }) },
          content: [{ text: "Hello" }],
        },
      },
      { dialogue: { characterId: "lead", content: [{ text: "Hi" }] } },
    ]);

    expect(presentationState.dialogue).toMatchObject({
      characterId: "lead",
      character: { sprite: { characterId: "tall" } },
    });
    expect(
      getLayerSizes(
        constructRenderState({
          presentationState,
          resources: createResources(characters),
          screen: SCREEN,
        }),
      ),
    ).toEqual([
      { width: 553, height: 865 },
      { width: 553, height: 865 },
    ]);
  });

  it.each([
    ["names no character", {}, []],
    [
      "names a character that does not exist",
      { characterId: "missing" },
      [["Character not found:", "missing"]],
    ],
  ])(
    "renders the authored sizes when the sprite group %s",
    (_label, sprite, expectedWarnings) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const renderState = renderLines(
          [
            {
              dialogue: {
                characterId: "tall",
                character: { sprite: createSprite(sprite) },
                content: [{ text: "Hello" }],
              },
            },
          ],
          characters,
        );

        expect(getLayerSizes(renderState)).toEqual([
          { width: 1106, height: 1730 },
          { width: 1106, height: 1730 },
        ]);
        expect(warn.mock.calls).toEqual(expectedWarnings);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("does not warn when the sprite group names an existing character", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      renderLines(
        [
          {
            dialogue: {
              character: { sprite: createSprite({ characterId: "tall" }) },
              content: [{ text: "Hello" }],
            },
          },
        ],
        characters,
      );

      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("character scale composed with a transform in the renderer", () => {
  let parseContainer;

  beforeAll(async () => {
    const { containerPlugin, spritePlugin, spritesheetAnimationPlugin } =
      await import("route-graphics");
    const parserPlugins = [
      containerPlugin,
      spritePlugin,
      spritesheetAnimationPlugin,
    ];
    parseContainer = (state) =>
      containerPlugin.parse({ state: structuredClone(state), parserPlugins });
  });

  // The geometry the renderer computes for a character container: its own
  // box and each layer's box, in rendered pixels.
  const getGeometry = (container) => {
    const parsed = parseContainer(container);
    const pick = ({ x, y, width, height, originX, originY }) => ({
      x,
      y,
      width,
      height,
      originX,
      originY,
    });

    return {
      container: pick(parsed),
      layers: parsed.children.map(pick),
    };
  };

  const renderCharacter = (item, characters) =>
    findElement(
      renderLines(showCharacter(item), characters).elements,
      `character-container-${item.id}`,
    );

  it("draws an oversized character like the stage-sized one under the same transform", () => {
    const stageSized = renderCharacter({
      id: "lead",
      transformId: "stageLeft",
      sprites: [{ id: "body", resourceId: "body" }],
    });
    const oversized = renderCharacter(
      {
        id: "tall",
        transformId: "stageLeft",
        sprites: [{ id: "body", resourceId: "bodyLarge" }],
      },
      { tall: { name: "Tall", scaleX: 0.5, scaleY: 0.5 } },
    );

    expect(getGeometry(oversized)).toEqual(getGeometry(stageSized));
    expect(getGeometry(oversized)).toEqual({
      container: {
        x: 413,
        y: 391,
        width: 415,
        height: 649,
        originX: 10,
        originY: 20,
      },
      layers: [{ x: 0, y: 0, width: 415, height: 649, originX: 0, originY: 0 }],
    });
  });

  it("is too large without the character scale", () => {
    const oversized = renderCharacter({
      id: "tall",
      transformId: "stageLeft",
      sprites: [{ id: "body", resourceId: "bodyLarge" }],
    });

    expect(getGeometry(oversized).container).toMatchObject({
      width: 830,
      height: 1298,
    });
  });

  it("rounds once, after the transform scale, for a fractional character size", () => {
    // 553 x 0.5 x 0.75 = 207.375 and 865 x 0.5 x 0.75 = 324.375. Rounding
    // the character size first would give 277 x 0.75 = 207.75, one pixel off.
    const scaled = renderCharacter(
      {
        id: "lead",
        transformId: "stageLeft",
        sprites: [{ id: "body", resourceId: "body" }],
      },
      { lead: { name: "Lead", scaleX: 0.5, scaleY: 0.5 } },
    );
    const exact = renderCharacter({
      id: "lead",
      transformId: "stageLeft",
      scaleX: 0.375,
      scaleY: 0.375,
      sprites: [{ id: "body", resourceId: "body" }],
    });

    expect(getGeometry(scaled)).toEqual(getGeometry(exact));
    expect(getGeometry(scaled).container).toMatchObject({
      width: 207,
      height: 324,
    });
  });

  it("composes with an item scale override the way the override alone scales the stage-sized character", () => {
    const override = { scaleX: 1.2, scaleY: 0.4, flipX: true };
    const stageSized = renderCharacter({
      id: "lead",
      transformId: "stageLeft",
      ...override,
      sprites: [{ id: "body", resourceId: "body" }],
    });
    const oversized = renderCharacter(
      {
        id: "tall",
        transformId: "stageLeft",
        ...override,
        sprites: [{ id: "body", resourceId: "bodyLarge" }],
      },
      { tall: { name: "Tall", scaleX: 0.5, scaleY: 0.5 } },
    );

    expect(getGeometry(oversized)).toEqual(getGeometry(stageSized));
  });
});

describe("RouteEngine character scale", () => {
  const createProjectData = (character) => ({
    screen: SCREEN,
    resources: createResources({ tall: character }),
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
                  actions: {
                    character: {
                      items: [
                        {
                          id: "tall",
                          transformId: "stageLeft",
                          sprites: [{ id: "body", resourceId: "bodyLarge" }],
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
        },
      },
    },
  });

  const getBodySize = (engine) =>
    getSize(
      findElement(
        engine.selectRenderState().elements,
        "character-container-tall-body",
      ),
    );

  it("renders the character at its resource scale and follows a project data update", () => {
    const engine = createRouteEngine({ handlePendingEffects: () => {} });
    engine.init({
      initialState: {
        projectData: createProjectData({
          name: "Tall",
          scaleX: 0.5,
          scaleY: 0.5,
        }),
      },
    });

    expect(getBodySize(engine)).toEqual({ width: 553, height: 865 });

    engine.handleActions({
      updateProjectData: {
        projectData: createProjectData({
          name: "Tall",
          scaleX: 0.25,
          scaleY: 0.5,
        }),
      },
    });

    expect(getBodySize(engine)).toEqual({ width: 276.5, height: 865 });

    engine.handleActions({
      updateProjectData: {
        projectData: createProjectData({ name: "Tall" }),
      },
    });

    expect(getBodySize(engine)).toEqual({ width: 1106, height: 1730 });
  });
});
