import { resetActionCases } from "./helpers/resetActionCases.js";
import {
  repoRoot,
  projectDataSchemaId,
  presentationActionsSchemaId,
  systemActionsSchemaId,
  l10nDataSchemaId,
  collectYamlFiles,
  createValidator,
} from "./helpers/createSchemaValidator.js";
import { describe, expect, it } from "vitest";
import { loadAll } from "js-yaml";
import { readFileSync } from "node:fs";
import path from "node:path";

const validateProjectData = createValidator(projectDataSchemaId);
const validatePresentationActions = createValidator(
  presentationActionsSchemaId,
);
const validateSystemActions = createValidator(systemActionsSchemaId);
const validateL10nData = createValidator(l10nDataSchemaId);

const createMinimalProjectData = (overrides = {}) => ({
  screen: {
    width: 1920,
    height: 1080,
  },
  resources: {},
  story: {
    initialSceneId: "scene1",
    scenes: {
      scene1: {
        name: "Scene 1",
        initialSectionId: "section1",
        sections: {
          section1: {
            name: "Section 1",
            lines: [
              {
                id: "line1",
                actions: {},
              },
            ],
          },
        },
      },
    },
  },
  ...overrides,
});

const createAudioUpdateProjectData = (property, keyframes, initialValue) => {
  const propertyConfig = { keyframes };
  if (initialValue !== undefined) {
    propertyConfig.initialValue = initialValue;
  }

  return createMinimalProjectData({
    resources: {
      audioEffects: {
        testedUpdate: {
          type: "update",
          tween: {
            [property]: propertyConfig,
          },
        },
      },
    },
  });
};

const createMinimalL10nData = (patches = []) => ({
  packages: {
    japanese: {
      language: "Japanese",
      files: [],
      patches,
    },
  },
});

describe("l10nData schema", () => {
  it("keeps runtime selection out of imported L10n data", () => {
    expect(
      validateL10nData({
        ...createMinimalL10nData(),
        activeL10nId: "japanese",
      }),
    ).toBe(false);
    expect(validateL10nData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: {
            additionalProperty: "activeL10nId",
          },
        }),
      ]),
    );
  });

  it.each([
    ["formatVersion", 1],
    ["locale", "ja-JP"],
    ["sourceLocale", "en-US"],
    ["sourceRevision", "source-revision-1"],
    ["fallbackLocales", ["en-US"]],
  ])("rejects the removed %s package field", (field, value) => {
    const l10nData = createMinimalL10nData();
    l10nData.packages.japanese[field] = value;

    expect(validateL10nData(l10nData)).toBe(false);
    expect(validateL10nData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: {
            additionalProperty: field,
          },
        }),
      ]),
    );
  });

  it("accepts exact payload schemas for every supported resource patch type", () => {
    const patches = [
      {
        type: "resource.achievement",
        operation: "add",
        resourceId: "localizedAchievement",
        payload: {
          type: "boolean",
          name: "Localized achievement",
          description: "Localized description",
        },
      },
      {
        type: "resource.animation",
        operation: "add",
        resourceId: "localizedAnimation",
        payload: {
          type: "update",
          tween: {
            alpha: {
              keyframes: [{ value: 1, duration: 100 }],
            },
          },
        },
      },
      {
        type: "resource.character",
        operation: "add",
        resourceId: "localizedCharacter",
        payload: {
          name: "Localized character",
        },
      },
      {
        type: "resource.color",
        operation: "add",
        resourceId: "localizedColor",
        payload: {
          hex: "#ABCDEF",
        },
      },
      {
        type: "resource.control",
        operation: "add",
        resourceId: "localizedControl",
        payload: {
          elements: [],
        },
      },
      {
        type: "resource.font",
        operation: "add",
        resourceId: "localizedFont",
        payload: {
          fileId: "localized-font",
        },
      },
      {
        type: "resource.image",
        operation: "add",
        resourceId: "localizedImage",
        payload: {
          fileId: "localized-image",
          width: 640,
          height: 360,
        },
      },
      {
        type: "resource.layout",
        operation: "add",
        resourceId: "localizedLayout",
        payload: {
          elements: [],
        },
      },
      {
        type: "resource.particle",
        operation: "add",
        resourceId: "localizedParticle",
        payload: {
          width: 640,
          height: 360,
          seed: 42,
          modules: {
            emission: {
              mode: "burst",
              burstCount: 12,
              particleLifetime: 30,
              source: {
                kind: "rect",
                data: { x: 0, y: 0, width: 640, height: 360 },
              },
            },
            appearance: {
              texture: {
                shape: "circle",
                radius: 5,
                color: "#FFFFFF",
              },
            },
          },
        },
      },
      {
        type: "resource.sound",
        operation: "add",
        resourceId: "localizedSound",
        payload: {
          fileId: "localized-sound",
        },
      },
      {
        type: "resource.spritesheet",
        operation: "add",
        resourceId: "localizedSpritesheet",
        payload: {
          fileId: "localized-spritesheet",
          jsonData: {},
          width: 640,
          height: 360,
        },
      },
      {
        type: "resource.textStyle",
        operation: "add",
        resourceId: "localizedTextStyle",
        payload: {
          fontId: "localizedFont",
          colorId: "localizedColor",
          fontSize: 24,
          fontWeight: "400",
          fontStyle: "normal",
          lineHeight: 1,
        },
      },
      {
        type: "resource.transform",
        operation: "add",
        resourceId: "localizedTransform",
        payload: {
          x: 120,
          y: 80,
        },
      },
      {
        type: "resource.video",
        operation: "add",
        resourceId: "localizedVideo",
        payload: {
          fileId: "localized-video",
          width: 640,
          height: 360,
        },
      },
    ];

    expect(validateL10nData(createMinimalL10nData(patches))).toBe(true);
    expect(validateL10nData.errors).toBeNull();
  });

  it("accepts complete imported package data", () => {
    expect(
      validateL10nData(
        createMinimalL10nData([
          {
            type: "line.dialogue",
            lineId: "greeting",
            payload: {
              content: [{ text: "こんにちは。" }],
            },
          },
          {
            type: "resource.image",
            operation: "add",
            resourceId: "station-sign-ja",
            payload: {
              fileId: "station-sign-ja-file",
              fileType: "image/png",
              width: 1024,
              height: 512,
            },
          },
        ]),
      ),
    ).toBe(true);
    expect(validateL10nData.errors).toBeNull();
  });

  it("requires dialogue action replacements to preserve content separately", () => {
    expect(
      validateL10nData(
        createMinimalL10nData([
          {
            type: "line.action",
            lineId: "greeting",
            actionType: "dialogue",
            ignoreFields: ["content"],
            payload: {
              ui: {
                resourceId: "japaneseDialogue",
              },
              content: [{ text: "Invalid inline content" }],
            },
          },
        ]),
      ),
    ).toBe(false);
  });

  it("validates resource payloads against their exact project resource schema", () => {
    expect(
      validateL10nData(
        createMinimalL10nData([
          {
            type: "resource.image",
            resourceId: "station-sign",
            payload: {
              fileId: "station-sign-ja-file",
              width: 1024,
            },
          },
        ]),
      ),
    ).toBe(false);
    expect(validateL10nData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "required",
          params: {
            missingProperty: "height",
          },
        }),
      ]),
    );
  });
});

describe("projectData schema", () => {
  it("accepts minimal valid projectData", () => {
    expect(validateProjectData(createMinimalProjectData())).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts an empty control action to clear the active control", () => {
    const projectData = createMinimalProjectData();
    projectData.story.scenes.scene1.sections.section1.lines[0].actions = {
      control: {},
    };

    expect(validatePresentationActions({ control: {} })).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("rejects removed layout.transitions resources", () => {
    const projectData = createMinimalProjectData({
      resources: {
        layouts: {
          legacyAnimatedLayout: {
            elements: [],
            transitions: [
              {
                id: "legacy-fade",
                type: "update",
                tween: {
                  alpha: {
                    keyframes: [{ duration: 300, value: 1 }],
                  },
                },
              },
            ],
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/layouts/legacyAnimatedLayout/transitions",
          keyword: "false schema",
        }),
      ]),
    );
  });

  it("accepts inline shader filters on nested layout elements", () => {
    const projectData = createMinimalProjectData({
      resources: {
        layouts: {
          shadedHud: {
            elements: [
              {
                id: "hud",
                type: "container",
                children: [
                  {
                    id: "portrait",
                    type: "sprite",
                    imageId: "portrait",
                    filters: [
                      {
                        id: "shade",
                        type: "shader",
                        time: true,
                        parameters: {
                          strength: 0.6,
                        },
                        source: {
                          webgl: {
                            fragment: "void main() {}",
                          },
                          webgpu: {
                            source: "@fragment fn mainFragment() {}",
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts conditional and loop template entries in layout filter arrays", () => {
    const shaderFilter = {
      id: "shade",
      type: "shader",
      source: {
        webgl: {
          fragment: "void main() {}",
        },
        webgpu: {
          source: "@fragment fn mainFragment() {}",
        },
      },
    };
    const projectData = createMinimalProjectData({
      resources: {
        layouts: {
          shadedHud: {
            elements: [
              {
                id: "conditional-panel",
                type: "rect",
                filters: [
                  {
                    "$if variables.shadingEnabled": [shaderFilter],
                    $else: [],
                  },
                ],
              },
              {
                id: "looped-panel",
                type: "rect",
                filters: [
                  {
                    "$for filter in variables.filters": [shaderFilter],
                  },
                ],
              },
            ],
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("rejects malformed layout shader filter envelopes", () => {
    const projectData = createMinimalProjectData({
      resources: {
        layouts: {
          shadedHud: {
            elements: [
              {
                id: "portrait",
                type: "sprite",
                imageId: "portrait",
                filters: [{ type: "shader" }],
              },
            ],
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/layouts/shadedHud/elements/0/filters/0",
          keyword: "required",
          params: {
            missingProperty: "id",
          },
        }),
      ]),
    );
  });

  it("accepts inline shader filters on background, character, and visual actions", () => {
    const shaderFilter = {
      id: "shade",
      type: "shader",
      time: true,
      parameters: {
        strength: 0.6,
        textStyle: 0.25,
        textStyleId: 0,
      },
      source: {
        webgl: {
          fragment: "void main() {}",
        },
        webgpu: {
          source: "@fragment fn mainFragment() {}",
        },
      },
    };

    expect(
      validatePresentationActions({
        background: {
          resourceId: "forest",
          filters: [shaderFilter],
        },
        character: {
          items: [
            {
              id: "lead",
              transformId: "center",
              sprites: [{ id: "body", resourceId: "leadBody" }],
              filters: [shaderFilter],
            },
          ],
        },
        visual: {
          items: [
            {
              id: "fog",
              resourceId: "fog",
              transformId: "fullscreen",
              filters: [shaderFilter],
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("rejects malformed action shader filter envelopes", () => {
    expect(
      validatePresentationActions({
        background: {
          resourceId: "forest",
          filters: [{ type: "shader" }],
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/background/filters/0",
          keyword: "required",
          params: {
            missingProperty: "id",
          },
        }),
      ]),
    );
  });

  it("accepts project-configured runtime defaults", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          config: {
            runtimeDefaults: {
              dialogueTextSpeed: 72,
              autoForwardDelay: 1800,
              autoForwardSpeed: 65,
              skipUnseenText: true,
              skipTransitionsAndAnimations: true,
              soundVolume: 40,
              musicVolume: 35,
              muteAll: false,
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    ["unknown config fields", { runtimeDefaults: {}, theme: "dark" }],
    ["unknown runtime defaults", { runtimeDefaults: { autoMode: true } }],
    ["out-of-range auto speed", { runtimeDefaults: { autoForwardSpeed: 101 } }],
    ["out-of-range sound volume", { runtimeDefaults: { soundVolume: -1 } }],
    ["negative auto delay", { runtimeDefaults: { autoForwardDelay: -1 } }],
    ["invalid setting types", { runtimeDefaults: { muteAll: "no" } }],
  ])("rejects %s", (_description, config) => {
    expect(validateProjectData(createMinimalProjectData({ config }))).toBe(
      false,
    );
  });

  it("accepts optional screen backgroundColor", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          screen: {
            width: 1920,
            height: 1080,
            backgroundColor: "#000000",
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts resource character nameVariableId", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            variables: {
              playerName: {
                type: "string",
                scope: "context",
                default: "Guest",
              },
            },
            characters: {
              protagonist: {
                name: "Protagonist",
                nameVariableId: "playerName",
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts a positive character resource scale and rejects any other", () => {
    const validateCharacter = (character) =>
      validateProjectData(
        createMinimalProjectData({
          resources: { characters: { protagonist: character } },
        }),
      );

    expect(
      validateCharacter({ name: "Protagonist", scaleX: 0.5, scaleY: 2 }),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
    expect(validateCharacter({ name: "Protagonist", scaleY: 0.25 })).toBe(true);

    for (const scale of [0, -1, "0.5", null, true]) {
      for (const field of ["scaleX", "scaleY"]) {
        expect(validateCharacter({ name: "Protagonist", [field]: scale })).toBe(
          false,
        );
        expect(validateProjectData.errors).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              instancePath: `/resources/characters/protagonist/${field}`,
            }),
          ]),
        );
      }
    }
  });

  it("accepts a character resource scale in an l10n resource patch", () => {
    const createL10nData = (payload) =>
      createMinimalL10nData([
        {
          type: "resource.character",
          operation: "add",
          resourceId: "protagonist",
          payload,
        },
      ]);

    expect(
      validateL10nData(
        createL10nData({ name: "Protagonist", scaleX: 0.5, scaleY: 0.5 }),
      ),
    ).toBe(true);
    expect(validateL10nData.errors).toBeNull();
    expect(
      validateL10nData(createL10nData({ name: "Protagonist", scaleX: 0 })),
    ).toBe(false);
  });

  it.each([
    ["images", "image", { fileId: "file-photo", width: 1106, height: 1730 }],
    ["videos", "video", { fileId: "file-clip", width: 1106, height: 1730 }],
    [
      "spritesheets",
      "spritesheet",
      {
        fileId: "file-blink",
        width: 1106,
        height: 1730,
        jsonData: { frames: {} },
        animations: { idle: { frames: [0, 1] } },
      },
    ],
  ])(
    "accepts a positive %s resource scale and rejects any other",
    (collection, type, resource) => {
      const validateResource = (scale) =>
        validateProjectData(
          createMinimalProjectData({
            resources: { [collection]: { shown: { ...resource, ...scale } } },
          }),
        );

      expect(validateResource({ scaleX: 0.5, scaleY: 2 })).toBe(true);
      expect(validateProjectData.errors).toBeNull();
      expect(validateResource({ scaleY: 0.25 })).toBe(true);

      for (const scale of [0, -1, "0.5", null, true]) {
        for (const field of ["scaleX", "scaleY"]) {
          expect(validateResource({ [field]: scale })).toBe(false);
          expect(validateProjectData.errors).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                instancePath: `/resources/${collection}/shown/${field}`,
              }),
            ]),
          );
        }
      }

      const createL10nData = (scale) =>
        createMinimalL10nData([
          {
            type: `resource.${type}`,
            operation: "add",
            resourceId: "shown",
            payload: { ...resource, ...scale },
          },
        ]);

      expect(
        validateL10nData(createL10nData({ scaleX: 0.5, scaleY: 0.5 })),
      ).toBe(true);
      expect(validateL10nData.errors).toBeNull();
      expect(validateL10nData(createL10nData({ scaleX: 0 }))).toBe(false);
    },
  );

  it("requires layout paginationSize to be a positive integer", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            layouts: {
              saveGrid: {
                paginationSize: 4,
                elements: [],
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();

    for (const paginationSize of [0, -1, 1.5]) {
      expect(
        validateProjectData(
          createMinimalProjectData({
            resources: {
              layouts: {
                saveGrid: { paginationSize, elements: [] },
              },
            },
          }),
        ),
      ).toBe(false);
    }
  });

  it("accepts character variables and numeric font weights", () => {
    const projectData = createMinimalProjectData({
      resources: {
        characters: {
          protagonist: {
            name: "Protagonist",
            variables: { expression: "smile", affinity: 3 },
          },
        },
        textStyles: {
          dialogue: {
            fontId: "body",
            colorId: "white",
            fontSize: 24,
            fontWeight: 400,
            fontStyle: "normal",
            lineHeight: 1,
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    [
      "update translation tracks",
      {
        type: "update",
        tween: {
          translateX: { keyframes: [{ value: 20, duration: 100 }] },
          translateY: { keyframes: [{ value: -10, duration: 100 }] },
        },
      },
    ],
    [
      "automatic tween timing",
      {
        type: "update",
        tween: { alpha: { auto: { duration: 200, delay: 25 } } },
      },
    ],
    [
      "automatic tween timing with an easing from the renderer enum",
      {
        type: "update",
        tween: {
          alpha: { auto: { duration: 200, easing: "easeInOutQuad" } },
        },
      },
    ],
    [
      "keyframe timing and start value",
      {
        type: "update",
        tween: {
          alpha: {
            keyframes: [{ startValue: 0, value: 1, delay: 25, duration: 200 }],
          },
        },
      },
    ],
    [
      "mask array",
      {
        type: "transition",
        mask: [
          {
            kind: "single",
            texture: "iris",
            progress: { keyframes: [{ value: 1, duration: 200 }] },
          },
        ],
      },
    ],
    [
      "mask object alongside a surface",
      {
        type: "transition",
        prev: {
          tween: {
            alpha: {
              keyframes: [{ value: 0, duration: 200 }],
            },
          },
        },
        mask: {
          kind: "single",
          texture: "iris",
          progress: { keyframes: [{ value: 1, duration: 200 }] },
        },
      },
    ],
  ])("accepts an animation with %s", (_label, animation) => {
    const projectData = createMinimalProjectData({
      resources: { animations: { opening: animation } },
    });

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    [
      "an empty draft transition",
      {
        type: "transition",
      },
    ],
    [
      "a transition with an empty transition-only payload",
      {
        type: "transition",
        complete: { payload: {} },
      },
    ],
    [
      "auto mixed with keyframes",
      {
        type: "update",
        tween: {
          alpha: {
            keyframes: [{ value: 1, duration: 200 }],
            auto: { duration: 200 },
          },
        },
      },
    ],
    [
      "auto mixed with keyframes and initialValue",
      {
        type: "update",
        tween: {
          alpha: {
            initialValue: 0,
            keyframes: [{ value: 1, duration: 200 }],
            auto: { duration: 200 },
          },
        },
      },
    ],
    [
      "auto mixed with initialValue",
      {
        type: "update",
        tween: {
          alpha: {
            initialValue: 0,
            auto: { duration: 200 },
          },
        },
      },
    ],
    [
      "auto on a transition surface tween",
      {
        type: "transition",
        next: {
          tween: { alpha: { auto: { duration: 200 } } },
        },
      },
    ],
    [
      "auto on mask progress",
      {
        type: "transition",
        mask: {
          kind: "single",
          texture: "iris",
          progress: { auto: { duration: 200 } },
        },
      },
    ],
    [
      "an auto easing outside the renderer enum",
      {
        type: "update",
        tween: {
          alpha: { auto: { duration: 200, easing: "nonesuch" } },
        },
      },
    ],
    [
      "a composite mask inside a mask array",
      {
        type: "transition",
        mask: [
          {
            kind: "single",
            texture: "iris",
            progress: { keyframes: [{ value: 1, duration: 200 }] },
          },
          {
            kind: "composite",
            combine: "max",
            items: [{ texture: "iris", channel: "red" }],
            progress: { keyframes: [{ value: 1, duration: 200 }] },
          },
        ],
      },
    ],
  ])("rejects an animation with %s", (_label, animation) => {
    const projectData = createMinimalProjectData({
      resources: { animations: { opening: animation } },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it("requires width and height on spritesheet resources", () => {
    const projectData = createMinimalProjectData({
      resources: {
        spritesheets: {
          animatedSky: {
            fileId: "animated-sky.png",
            jsonData: {
              frames: {},
            },
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/spritesheets/animatedSky",
          keyword: "required",
          params: {
            missingProperty: "width",
          },
        }),
        expect.objectContaining({
          instancePath: "/resources/spritesheets/animatedSky",
          keyword: "required",
          params: {
            missingProperty: "height",
          },
        }),
      ]),
    );
  });

  const createSpritesheetAnimationProject = (frames) =>
    createMinimalProjectData({
      resources: {
        spritesheets: {
          animatedSky: {
            fileId: "animated-sky.png",
            width: 32,
            height: 32,
            jsonData: {
              frames: {
                10: { frame: { x: 0, y: 0, w: 32, h: 32 } },
                2: { frame: { x: 32, y: 0, w: 32, h: 32 } },
              },
            },
            animations: {
              calm: { frames },
            },
          },
        },
      },
    });

  it.each([
    ["frame names", ["10", "2"]],
    ["numeric frame indexes", [0, 1]],
    ["mixed frame names and indexes", [0, "2"]],
  ])("accepts spritesheet animation %s", (_label, frames) => {
    expect(validateProjectData(createSpritesheetAnimationProject(frames))).toBe(
      true,
    );
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    ["boolean", true],
    ["null", null],
    ["object", { name: "10" }],
    ["array", [0]],
  ])("rejects a %s spritesheet animation frame", (_label, frame) => {
    expect(
      validateProjectData(createSpritesheetAnimationProject([0, frame])),
    ).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath:
            "/resources/spritesheets/animatedSky/animations/calm/frames/1",
        }),
      ]),
    );
  });

  it("accepts structured and legacy particle resources", () => {
    const projectData = createMinimalProjectData({
      resources: {
        particles: {
          fireflies: {
            width: 640,
            height: 360,
            seed: 42,
            modules: {
              emission: {
                mode: "burst",
                burstCount: 12,
                particleLifetime: 30,
                source: {
                  kind: "rect",
                  data: { x: 0, y: 0, width: 640, height: 360 },
                },
              },
              appearance: {
                texture: {
                  shape: "circle",
                  radius: 5,
                  color: "#FFFFFF",
                },
              },
            },
          },
          snow: {
            width: 1920,
            height: 1080,
            texture: "snowflake",
            behaviors: [
              {
                type: "spawnShape",
                config: {
                  type: "rect",
                  data: { x: 0, y: 0, w: 1920, h: 10 },
                },
              },
            ],
            emitter: {
              lifetime: { min: 4, max: 8 },
              frequency: 0.05,
            },
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("requires particle dimensions and one supported particle configuration", () => {
    const projectData = createMinimalProjectData({
      resources: {
        particles: {
          incomplete: {
            width: 640,
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/particles/incomplete",
          keyword: "required",
          params: {
            missingProperty: "height",
          },
        }),
        expect.objectContaining({
          instancePath: "/resources/particles/incomplete",
          keyword: "oneOf",
        }),
      ]),
    );
  });

  it("rejects non-hex screen backgroundColor", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          screen: {
            width: 1920,
            height: 1080,
            backgroundColor: "black",
          },
        }),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/screen/backgroundColor",
          keyword: "pattern",
        }),
      ]),
    );
  });

  it("accepts background transformId and inline transform fields in presentation actions", () => {
    expect(
      validatePresentationActions({
        background: {
          resourceId: "bg1",
          transformId: "centerStage",
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validatePresentationActions({
        background: {
          resourceId: "bg1",
          x: 100,
          y: 120,
          anchorX: 0,
          anchorY: 1,
          scaleX: 1.2,
          scaleY: 0.8,
          flipX: true,
          flipY: false,
          rotation: -8,
          originX: 64,
          originY: 128,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validatePresentationActions({
        character: {
          items: [
            {
              id: "lead",
              x: 920,
              y: 980,
              anchorX: 0.5,
              anchorY: 1,
              scaleX: 0.8,
              scaleY: 0.9,
              flipX: true,
              flipY: false,
              rotation: 12,
              originX: 64,
              originY: 128,
            },
          ],
        },
        visual: {
          items: [
            {
              id: "fog",
              x: 100,
              y: 120,
              anchorX: 0,
              anchorY: 0,
              scaleX: 1.2,
              scaleY: 1.3,
              flipX: false,
              flipY: true,
              rotation: -8,
              originX: 20,
              originY: 40,
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts spritesheet playback fields in background actions", () => {
    expect(
      validatePresentationActions({
        background: {
          resourceId: "animatedSky",
          animationName: "storm",
          animationSpeed: 0.4,
          loop: true,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts transform origins and flips in resource transforms", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            transforms: {
              centerStage: {
                x: 960,
                y: 540,
                anchorX: 0.5,
                anchorY: 0.5,
                scaleX: 1,
                scaleY: 1,
                flipX: true,
                flipY: false,
                rotation: 0,
                originX: 64,
                originY: 128,
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("requires transform flip fields to be boolean", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            transforms: {
              centerStage: {
                flipX: "true",
                flipY: 1,
              },
            },
          },
        }),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/transforms/centerStage/flipX",
        }),
        expect.objectContaining({
          instancePath: "/resources/transforms/centerStage/flipY",
        }),
      ]),
    );
  });

  it("accepts background colorId in presentation actions", () => {
    expect(
      validatePresentationActions({
        background: {
          colorId: "backdrop",
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            colors: {
              backdrop: {
                hex: "#101820",
              },
            },
          },
          story: {
            initialSceneId: "scene1",
            scenes: {
              scene1: {
                name: "Scene 1",
                initialSectionId: "section1",
                sections: {
                  section1: {
                    name: "Section 1",
                    lines: [
                      {
                        id: "line1",
                        actions: {
                          background: {
                            colorId: "backdrop",
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts preferred background alpha and legacy opacity in presentation actions", () => {
    expect(
      validatePresentationActions({
        background: {
          alpha: 0.64,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validatePresentationActions({
        background: {
          opacity: 0.72,
          blur: {
            x: 6,
            y: 9,
            quality: 3,
            kernelSize: 9,
            repeatEdgePixels: true,
          },
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validatePresentationActions({
        background: {
          blur: null,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts preferred screen alpha and legacy opacity in presentation actions", () => {
    expect(
      validatePresentationActions({
        screen: {
          alpha: 0.64,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validatePresentationActions({
        screen: {
          opacity: 0.72,
          blur: {
            x: 6,
            y: 9,
            quality: 3,
            kernelSize: 9,
            repeatEdgePixels: true,
          },
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validatePresentationActions({
        screen: {
          blur: null,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts character and visual item transform overrides and appearance in presentation actions", () => {
    expect(
      validatePresentationActions({
        character: {
          items: [
            {
              id: "lead",
              transformId: "center",
              x: 920,
              y: 980,
              anchorX: 0.5,
              anchorY: 1,
              scaleX: 0.8,
              scaleY: 0.9,
              flipX: true,
              flipY: false,
              rotation: 12,
              originX: 64,
              originY: 128,
              alpha: 0.72,
              blur: {
                x: 6,
                y: 9,
                quality: 3,
                kernelSize: 9,
                repeatEdgePixels: true,
              },
              sprites: [
                {
                  id: "body",
                  resourceId: "leadBody",
                  animationName: "idle",
                  animationSpeed: 0.25,
                  loop: true,
                },
              ],
            },
            {
              id: "legacy-lead",
              transformId: "center",
              opacity: 0.6,
              sprites: [
                {
                  id: "body",
                  resourceId: "leadBody",
                },
              ],
            },
          ],
        },
        visual: {
          items: [
            {
              id: "fog",
              resourceId: "fog",
              transformId: "fullscreen",
              x: 100,
              y: 120,
              anchorX: 0,
              anchorY: 0,
              scaleX: 1.2,
              scaleY: 1.3,
              flipX: false,
              flipY: true,
              rotation: -8,
              originX: 20,
              originY: 40,
              alpha: 0.45,
              blur: null,
            },
            {
              id: "legacy-fog",
              resourceId: "fog",
              transformId: "fullscreen",
              opacity: 0.35,
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts text-backed visual items with rich text content", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title",
              text: {
                content: [
                  {
                    text: "Kanji",
                    furigana: {
                      text: "furigana",
                      textStyleId: "ruby",
                    },
                  },
                  {
                    text: " title",
                    textStyleId: "accent",
                  },
                ],
                textStyleId: "title",
                width: 640,
              },
              transformId: "titleTop",
              layer: 70,
              opacity: 0.9,
              animations: {
                resourceId: "fadeIn",
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts partial text-backed visual item patches", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title",
              text: {
                content: "Chapter 2",
              },
            },
            {
              id: "subtitle",
              text: {
                textStyleId: "subtitleMuted",
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts inline-layout visual items with inline transforms", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title-card",
              layout: {
                elements: [
                  {
                    id: "title",
                    type: "text",
                    content: "Chapter 1",
                    textStyleId: "title",
                  },
                  {
                    id: "badge",
                    type: "sprite",
                    imageId: "badge",
                  },
                ],
              },
              transform: {
                x: 960,
                y: 180,
                anchorX: 0.5,
                anchorY: 0.5,
                scaleX: 1,
                scaleY: 1,
                flipX: true,
                flipY: false,
                rotation: 0,
              },
              layer: 70,
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts inline-layout and inline-transform visual patches", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title-card",
              layout: {
                elements: [],
              },
            },
            {
              id: "status-card",
              transform: {
                y: 240,
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("rejects ambiguous inline-layout subjects and transforms", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title-card",
              resourceId: "title-card",
              layout: { elements: [] },
            },
          ],
        },
      }),
    ).toBe(false);

    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title-card",
              layout: { elements: [] },
              transformId: "center",
              transform: { x: 0 },
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it("rejects ambiguous text-backed visual items", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title",
              resourceId: "titleImage",
              text: {
                content: "Chapter 1",
                textStyleId: "title",
              },
            },
          ],
        },
      }),
    ).toBe(false);

    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "title",
              text: {
                type: "text",
                content: "Chapter 1",
                textStyleId: "title",
              },
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it("requires transformId when character sprites are supplied", () => {
    expect(
      validatePresentationActions({
        character: {
          items: [
            {
              id: "lead",
              sprites: [
                {
                  id: "body",
                  resourceId: "leadBody",
                },
              ],
            },
          ],
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/character/items/0",
          keyword: "required",
          params: expect.objectContaining({
            missingProperty: "transformId",
          }),
        }),
      ]),
    );
  });

  it("accepts predefined visual layers in presentation actions", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "fog",
              resourceId: "fog",
              transformId: "fullscreen",
              layer: 30,
            },
            {
              id: "sparkle",
              resourceId: "sparkle",
              transformId: "fullscreen",
              layer: 70,
            },
            {
              id: "vignette",
              resourceId: "vignette",
              transformId: "fullscreen",
              layer: 90,
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("rejects non-visual layer values", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "fog",
              resourceId: "fog",
              layer: 20,
            },
          ],
        },
      }),
    ).toBe(false);

    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "vignette",
              resourceId: "vignette",
              layer: 80,
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it("accepts animation playback continuity in presentation action payloads", () => {
    expect(
      validatePresentationActions({
        background: {
          resourceId: "bg1",
          animations: {
            resourceId: "fadeIn",
            playback: {
              continuity: "persistent",
              speed: 2,
            },
          },
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts animation playback speed without explicit continuity", () => {
    expect(
      validatePresentationActions({
        character: {
          items: [
            {
              id: "hero",
              animations: {
                resourceId: "slide",
                playback: {
                  speed: 0.5,
                },
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts animation playback loop without putting it on the resource", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "ambient-cloud",
              animations: {
                resourceId: "drift",
                playback: {
                  loop: true,
                  speed: 0.5,
                },
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("rejects non-boolean animation playback loop values", () => {
    expect(
      validatePresentationActions({
        background: {
          resourceId: "bg1",
          animations: {
            resourceId: "drift",
            playback: {
              loop: "forever",
            },
          },
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/background/animations/playback/loop",
          keyword: "type",
        }),
      ]),
    );
  });

  it("rejects invalid animation playback speed in presentation actions", () => {
    expect(
      validatePresentationActions({
        visual: {
          items: [
            {
              id: "burst",
              animations: {
                resourceId: "pulse",
                playback: {
                  speed: 0,
                },
              },
            },
          ],
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/visual/items/0/animations/playback/speed",
          keyword: "exclusiveMinimum",
        }),
      ]),
    );
  });

  it("accepts whole-screen animation selections in presentation actions", () => {
    expect(
      validatePresentationActions({
        screen: {
          animations: {
            resourceId: "screenCrossFade",
          },
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validateProjectData(
        createMinimalProjectData({
          story: {
            initialSceneId: "scene1",
            scenes: {
              scene1: {
                name: "Scene 1",
                initialSectionId: "section1",
                sections: {
                  section1: {
                    name: "Section 1",
                    lines: [
                      {
                        id: "line1",
                        actions: {
                          screen: {
                            animations: {
                              resourceId: "screenCrossFade",
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each(resetActionCases)(
    "accepts whole-screen transition payloads on section navigation actions via %s %j",
    (actionType, options) => {
      for (const actions of [
        {
          sectionTransition: {
            sectionId: "chapter2",
            screen: {
              animations: {
                resourceId: "screenCrossFade",
              },
            },
          },
        },
        {
          [actionType]: {
            ...options,
            sectionId: "title",
            screen: {
              animations: {
                resourceId: "screenMaskReveal",
              },
            },
          },
        },
        {
          sectionTransition: {
            sectionId: "title",
            resetStory: true,
          },
        },
        {
          sectionTransition: {
            sectionId: "title",
            resetStory: false,
            screen: {
              animations: {
                resourceId: "screenMaskReveal",
              },
            },
          },
        },
      ]) {
        expect(validateSystemActions(actions)).toBe(true);
        expect(validateSystemActions.errors).toBeNull();
      }

      expect(
        validateSystemActions({
          sectionTransition: {
            sectionId: "title",
            resetStory: "yes",
          },
        }),
      ).toBe(false);

      expect(
        validateProjectData(
          createMinimalProjectData({
            story: {
              initialSceneId: "scene1",
              scenes: {
                scene1: {
                  name: "Scene 1",
                  initialSectionId: "section1",
                  sections: {
                    section1: {
                      name: "Section 1",
                      lines: [
                        {
                          id: "line1",
                          actions: {
                            sectionTransition: {
                              sectionId: "section2",
                              screen: {
                                animations: {
                                  resourceId: "screenCrossFade",
                                },
                              },
                            },
                          },
                        },
                      ],
                    },
                    section2: {
                      name: "Section 2",
                      lines: [
                        {
                          id: "line1",
                          actions: {
                            [actionType]: {
                              ...options,
                              sectionId: "section1",
                              screen: {
                                animations: {
                                  resourceId: "screenMaskReveal",
                                },
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          }),
        ),
      ).toBe(true);
      expect(validateProjectData.errors).toBeNull();
    },
  );

  it("accepts independent dialogue speaker and sprite persistence", () => {
    expect(
      validatePresentationActions({
        dialogue: {
          characterId: "alice",
          character: {
            name: "Alias",
          },
          persistCharacter: true,
          persistSprite: false,
          content: [{ text: "Hello" }],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts dialogue textSpeed as a one-line reveal speed override", () => {
    expect(
      validatePresentationActions({
        dialogue: {
          textSpeed: 12,
          content: [{ text: "Hello" }],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("rejects non-numeric dialogue textSpeed overrides", () => {
    expect(
      validatePresentationActions({
        dialogue: {
          textSpeed: "slow",
          content: [{ text: "Hello" }],
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/dialogue/textSpeed",
          keyword: "type",
        }),
      ]),
    );
  });

  it("accepts layered dialogue character sprite groups in presentation actions", () => {
    expect(
      validatePresentationActions({
        dialogue: {
          characterId: "alice",
          character: {
            name: "Alias",
            sprite: {
              transformId: "dialoguePortraitLeft",
              items: [
                {
                  id: "base",
                  resourceId: "aliceBody",
                  animationName: "idle",
                  animationSpeed: 0.25,
                  loop: true,
                },
                { id: "face", resourceId: "aliceSmile" },
              ],
              animations: {
                resourceId: "portraitIn",
                playback: {
                  continuity: "render",
                },
              },
            },
          },
          content: [{ text: "Hello" }],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts the character a dialogue sprite group names", () => {
    const validateSprite = (sprite) =>
      validatePresentationActions({
        dialogue: {
          characterId: "bob",
          character: {
            sprite: {
              transformId: "dialoguePortraitLeft",
              items: [{ id: "base", resourceId: "aliceBody" }],
              ...sprite,
            },
          },
          content: [{ text: "Hello" }],
        },
      });

    expect(validateSprite({ characterId: "alice" })).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
    expect(validateSprite({ characterId: 12 })).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/dialogue/character/sprite/characterId",
        }),
      ]),
    );
  });

  it("accepts dialogue characterName as a compatibility alias", () => {
    expect(
      validatePresentationActions({
        dialogue: {
          characterId: "alice",
          characterName: "Alias",
          content: [{ text: "Hello" }],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts BGM actions with authored volume", () => {
    expect(
      validatePresentationActions({
        bgm: {
          resourceId: "music_1",
          loop: true,
          volume: 75,
          startDelayMs: 120,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts multi-sound BGM and Voice channels and arbitrary SFX channels", () => {
    expect(
      validatePresentationActions({
        bgm: {
          volume: 80,
          muted: false,
          pan: -0.25,
          loop: true,
          sounds: [
            {
              id: "theme",
              resourceId: "music_1",
              muted: false,
              pan: -0.4,
              playbackRate: 1.25,
              startAt: 2,
              endAt: 12,
            },
            { id: "ambience", resourceId: "forest", volume: 40 },
          ],
        },
        voice: {
          loop: true,
          volume: 90,
          sounds: [
            { id: "alice", resourceId: "alice_001" },
            {
              id: "narrator",
              resourceId: "narrator_001",
              startDelayMs: 200,
              endAt: null,
            },
          ],
        },
        sfx: {
          channels: [
            {
              id: "ui",
              volume: 80,
              loop: true,
              sounds: [{ id: "click", resourceId: "click" }],
            },
            {
              id: "environment",
              pan: 0.5,
              applyMode: "persistent",
              sounds: [{ id: "rain", resourceId: "rain", loop: true }],
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();
  });

  it("accepts begin and end update-effect selections on channel sounds", () => {
    const effectSound = {
      id: "theme",
      resourceId: "music_1",
      beginEffect: { resourceId: "fade-in", playback: { speed: 1.5 } },
      endEffect: { resourceId: "fade-out" },
    };

    for (const actions of [
      { bgm: { sounds: [effectSound] } },
      { sfx: { items: [effectSound] } },
      {
        sfx: {
          channels: [{ id: "music", sounds: [effectSound] }],
        },
      },
      { voice: { sounds: [effectSound] } },
    ]) {
      expect(validatePresentationActions(actions)).toBe(true);
      expect(validatePresentationActions.errors).toBeNull();
    }
  });

  it("rejects an invalid SFX channel apply mode", () => {
    expect(
      validatePresentationActions({
        sfx: {
          channels: [
            {
              id: "environment",
              applyMode: "scene",
              sounds: [{ id: "rain", resourceId: "rain" }],
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it("rejects invalid sound output and playback controls", () => {
    const invalidSoundOverrides = [
      { muted: "yes" },
      { pan: 1.1 },
      { playbackRate: -0.1 },
      { startAt: -1 },
      { endAt: -1 },
    ];

    invalidSoundOverrides.forEach((override) => {
      expect(
        validatePresentationActions({
          sfx: {
            channels: [
              {
                id: "ui",
                sounds: [{ id: "invalid", resourceId: "invalid", ...override }],
              },
            ],
          },
        }),
      ).toBe(false);
    });
  });

  it("rejects legacy single-sound fields on canonical BGM and Voice actions", () => {
    const invalidFieldsByAction = {
      bgm: [
        ["resourceId", "legacy"],
        ["startDelayMs", 500],
      ],
      voice: [
        ["resourceId", "legacy"],
        ["startDelayMs", 500],
      ],
    };

    Object.entries(invalidFieldsByAction).forEach(
      ([actionType, invalidFields]) => {
        invalidFields.forEach(([field, value]) => {
          expect(
            validatePresentationActions({
              [actionType]: {
                sounds: [{ id: "canonical", resourceId: "canonical" }],
                [field]: value,
              },
            }),
          ).toBe(false);
        });
      },
    );
  });

  it("rejects mixing legacy SFX items with channels", () => {
    expect(
      validatePresentationActions({
        sfx: {
          items: [{ id: "legacy", resourceId: "legacy" }],
          channels: [{ id: "ui", sounds: [] }],
        },
      }),
    ).toBe(false);
  });

  it("accepts sound defaults in global and scene-grouped voice resources", () => {
    expect(
      validatePresentationActions({
        voice: {
          resourceId: "alice_001",
          volume: 75,
          loop: false,
          startDelayMs: 120,
        },
      }),
    ).toBe(true);
    expect(validatePresentationActions.errors).toBeNull();

    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            sounds: {
              music_1: {
                fileId: "audio/music_1.ogg",
                muted: false,
                pan: -0.25,
                playbackRate: 1.1,
                startAt: 2,
                endAt: null,
              },
            },
            voices: {
              scene1: {
                alice_001: {
                  fileId: "voices/scene1/alice_001.ogg",
                  loop: true,
                  volume: 80,
                  muted: false,
                  pan: 0.25,
                  startDelayMs: 120,
                  playbackRate: 0.9,
                  startAt: 1,
                  endAt: 4,
                },
              },
            },
          },
          story: {
            initialSceneId: "scene1",
            scenes: {
              scene1: {
                name: "Scene 1",
                initialSectionId: "section1",
                sections: {
                  section1: {
                    name: "Section 1",
                    lines: [
                      {
                        id: "line1",
                        actions: {
                          voice: {
                            resourceId: "alice_001",
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("rejects raw fileId on voice presentation actions", () => {
    expect(
      validatePresentationActions({
        voice: {
          fileId: "voices/scene1/alice_001.ogg",
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: expect.objectContaining({
            additionalProperty: "fileId",
          }),
        }),
      ]),
    );
  });

  it("rejects legacy audio delay fields", () => {
    expect(
      validatePresentationActions({
        bgm: {
          resourceId: "theme",
          delay: 100,
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: expect.objectContaining({
            additionalProperty: "delay",
          }),
        }),
      ]),
    );

    expect(
      validatePresentationActions({
        sfx: {
          items: [
            {
              id: "click",
              resourceId: "click",
              delay: 100,
            },
          ],
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: expect.objectContaining({
            additionalProperty: "delay",
          }),
        }),
      ]),
    );

    expect(
      validatePresentationActions({
        voice: {
          resourceId: "alice_001",
          delay: 100,
        },
      }),
    ).toBe(false);
    expect(validatePresentationActions.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: expect.objectContaining({
            additionalProperty: "delay",
          }),
        }),
      ]),
    );
  });

  it("parses all VT YAML specs", () => {
    const vtSpecsRoot = path.join(repoRoot, "vt", "specs");
    const vtSpecPaths = collectYamlFiles(vtSpecsRoot);
    const parseFailures = [];

    for (const specPath of vtSpecPaths) {
      try {
        loadAll(readFileSync(specPath, "utf8")).filter(
          (document) => document !== undefined,
        );
      } catch (error) {
        parseFailures.push({
          specPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    expect(parseFailures).toEqual([]);
  });

  it("rejects non-hex color resources", () => {
    const projectData = createMinimalProjectData({
      resources: {
        colors: {
          colorPrimary: {
            hex: "white",
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/colors/colorPrimary/hex",
        }),
      ]),
    );
  });

  it("rejects authored projectData.contexts", () => {
    const projectData = createMinimalProjectData({
      contexts: {
        replay: {},
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: expect.objectContaining({
            additionalProperty: "contexts",
          }),
        }),
      ]),
    );
  });

  it("rejects legacy animations.in/out/update selection objects", () => {
    const projectData = createMinimalProjectData({
      story: {
        initialSceneId: "scene1",
        scenes: {
          scene1: {
            name: "Scene 1",
            initialSectionId: "section1",
            sections: {
              section1: {
                name: "Section 1",
                lines: [
                  {
                    id: "line1",
                    actions: {
                      background: {
                        resourceId: "bg1",
                        animations: {
                          in: {
                            resourceId: "fadeIn",
                          },
                        },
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

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath:
            "/story/scenes/scene1/sections/section1/lines/0/actions/background/animations",
        }),
      ]),
    );
  });

  it("rejects legacy animation resource types", () => {
    const projectData = createMinimalProjectData({
      resources: {
        animations: {
          fadeIn: {
            type: "live",
            tween: {
              alpha: {
                keyframes: [
                  {
                    duration: 500,
                    value: 1,
                  },
                ],
              },
            },
          },
          crossFade: {
            type: "replace",
            next: {
              tween: {
                alpha: {
                  keyframes: [
                    {
                      duration: 500,
                      value: 1,
                    },
                  ],
                },
              },
            },
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/animations/fadeIn/type",
        }),
        expect.objectContaining({
          instancePath: "/resources/animations/crossFade/type",
        }),
      ]),
    );
  });

  it("rejects animation playback continuity authored on resources", () => {
    const projectData = createMinimalProjectData({
      resources: {
        animations: {
          fadeIn: {
            type: "transition",
            playback: {
              continuity: "persistent",
            },
            next: {
              tween: {
                alpha: {
                  keyframes: [
                    {
                      duration: 500,
                      value: 1,
                    },
                  ],
                },
              },
            },
          },
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/animations/fadeIn",
          keyword: "additionalProperties",
          params: expect.objectContaining({
            additionalProperty: "playback",
          }),
        }),
      ]),
    );
  });

  it("accepts templated save/load slot ids in system actions", () => {
    expect(
      validateSystemActions({
        saveSlot: {
          slotId: "${slot.slotId}",
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();

    expect(
      validateSystemActions({
        loadSlot: {
          slotId: "_event.slotId",
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it("accepts localization package selection as a system action", () => {
    expect(
      validateSystemActions({
        updateLocalizationPackage: {
          l10nId: "japanese",
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();

    expect(
      validateSystemActions({
        updateLocalizationPackage: {
          l10nId: null,
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it("accepts confirm dialog system actions", () => {
    expect(
      validateSystemActions({
        showConfirmDialog: {
          resourceId: "saveOverwriteConfirmLayout",
          confirmActions: {
            saveSlot: {
              slotId: "_event.slotId",
            },
          },
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();

    expect(
      validateSystemActions({
        hideConfirmDialog: {},
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it("accepts conditional system actions", () => {
    expect(
      validateSystemActions({
        conditional: {
          branches: [
            {
              when: {
                gte: [{ var: "variables.trust" }, 70],
              },
              actions: {
                jumpToLine: {
                  lineId: "trustedRoute",
                },
              },
            },
            {
              actions: {
                jumpToLine: {
                  lineId: "fallbackRoute",
                },
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it("rejects multiple direct navigation actions in system batches", () => {
    expect(
      validateSystemActions({
        jumpToLine: { lineId: "intermediate" },
        sectionTransition: { sectionId: "final" },
      }),
    ).toBe(false);
    expect(validateSystemActions.errors).not.toBeNull();

    expect(
      validateSystemActions({
        conditional: {
          branches: [
            {
              when: true,
              actions: {
                jumpToLine: { lineId: "intermediate" },
                nextLine: {},
              },
            },
          ],
        },
      }),
    ).toBe(false);
    expect(validateSystemActions.errors).not.toBeNull();
  });

  it("accepts recursive weighted actions and refuses the removed integer form", () => {
    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "integer",
            min: -10,
            max: 20,
          },
          variableId: "lastRoll",
        },
      }),
    ).toBe(false);

    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "weighted",
            outcomes: [
              {
                weight: 3,
                actions: {
                  updateVariable: {
                    id: "common",
                    operations: [
                      { variableId: "result", op: "set", value: "common" },
                    ],
                  },
                },
              },
              {
                weight: 1,
                actions: {
                  jumpToLine: { lineId: "rareRoute" },
                },
              },
            ],
          },
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it("accepts updateVariable random operations", () => {
    expect(
      validateSystemActions({
        updateVariable: {
          id: "roll",
          operations: [
            {
              variableId: "dice",
              op: "random",
              distribution: { type: "integer", min: 1, max: 6 },
            },
            { variableId: "dice", op: "increment", value: 2 },
            {
              variableId: "weather",
              op: "random",
              distribution: {
                type: "weighted",
                values: [
                  { weight: 60, value: "sunny" },
                  { weight: 0, value: 3 },
                  { weight: 40, value: true },
                ],
              },
            },
          ],
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it("rejects malformed updateVariable random operations", () => {
    const integer = { type: "integer", min: 1, max: 6 };
    const operations = [
      { variableId: "dice", op: "random" },
      { variableId: "dice", op: "random", distribution: integer, value: 1 },
      { variableId: "dice", op: "random", distribution: integer, roundTo: 2 },
      { variableId: "", op: "random", distribution: integer },
      { op: "random", distribution: integer },
      { variableId: "dice", op: "set", value: 1, distribution: integer },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "integer", min: "${variables.low}", max: 6 },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "integer", min: 1.5, max: 6 },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "integer", min: 1 },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: {
          type: "integer",
          min: 0,
          max: Number.MAX_SAFE_INTEGER + 1,
        },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "integer", min: 1, max: 6, sides: 6 },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "integer", min: 1, max: 6, shape: "uniform" },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "weighted", values: [] },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "weighted", values: [{ weight: 0, value: 1 }] },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: { type: "weighted", values: [{ weight: 1 }] },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: {
          type: "weighted",
          values: [{ weight: 1, value: { nested: true } }],
        },
      },
      {
        variableId: "dice",
        op: "random",
        distribution: {
          type: "weighted",
          outcomes: [{ weight: 1, actions: {} }],
        },
      },
    ];

    operations.forEach((operation) => {
      expect(
        validateSystemActions({
          updateVariable: { id: "roll", operations: [operation] },
        }),
      ).toBe(false);
    });
  });

  it("rejects malformed random distribution shapes", () => {
    expect(validateSystemActions({ random: {} })).toBe(false);
    // Only the distribution type is wrong.
    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "integer",
            outcomes: [{ weight: 1, actions: {} }],
          },
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "weighted",
            outcomes: [
              { weight: 0, actions: {} },
              { weight: 0, actions: {} },
            ],
          },
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "weighted",
            outcomes: [{ weight: 1 }],
          },
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "weighted",
            outcomes: [{ weight: "${variables.weight}", actions: {} }],
          },
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "weighted",
            outcomes: [{ value: "removed", weight: 1, actions: {} }],
          },
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: {
            type: "weighted",
            outcomes: [{ weight: 1, actions: {} }],
          },
          variableId: "lastRoll",
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: { type: "integer", min: 1, max: 6 },
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: { type: "dice", sides: 6 },
          variableId: "lastRoll",
        },
      }),
    ).toBe(false);
    expect(
      validateSystemActions({
        random: {
          distribution: { type: "chance", probability: 0.5 },
          variableId: "lastRoll",
        },
      }),
    ).toBe(false);
  });

  it("rejects all-zero weighted outcomes on story lines", () => {
    const projectData = createMinimalProjectData();
    projectData.story.scenes.scene1.sections.section1.lines[0].actions = {
      random: {
        distribution: {
          type: "weighted",
          outcomes: [
            { weight: 0, actions: {} },
            { weight: 0, actions: {} },
          ],
        },
      },
    };

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it("accepts random actions on story lines", () => {
    const projectData = createMinimalProjectData();
    projectData.story.scenes.scene1.sections.section1.lines[0].actions = {
      random: {
        distribution: {
          type: "weighted",
          outcomes: [
            { weight: 1, actions: {} },
            { weight: 3, actions: { nextLine: {} } },
          ],
        },
      },
    };

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("rejects multiple direct navigation actions on story lines", () => {
    const projectData = createMinimalProjectData();
    projectData.story.scenes.scene1.sections.section1.lines[0].actions = {
      jumpToLine: { lineId: "intermediate" },
      sectionTransition: { sectionId: "final" },
    };

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it("accepts conditional actions on story lines", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          story: {
            initialSceneId: "scene1",
            scenes: {
              scene1: {
                name: "Scene 1",
                initialSectionId: "section1",
                sections: {
                  section1: {
                    name: "Section 1",
                    lines: [
                      {
                        id: "line1",
                        actions: {
                          conditional: {
                            branches: [
                              {
                                when: {
                                  eq: [{ var: "variables.role" }, "admin"],
                                },
                                actions: {
                                  jumpToLine: {
                                    lineId: "adminRoute",
                                  },
                                },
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
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts computed variable declarations", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            variables: {
              hp: {
                type: "number",
                scope: "context",
                default: 80,
              },
              maxHp: {
                type: "number",
                scope: "context",
                default: 100,
              },
              hpPercent: {
                type: "number",
                scope: "context",
                computed: {
                  branches: [
                    {
                      when: {
                        lte: [{ var: "variables.maxHp" }, 0],
                      },
                      expr: 0,
                    },
                  ],
                  default: {
                    expr: {
                      round: [
                        {
                          mul: [
                            {
                              div: [
                                { var: "variables.hp" },
                                { var: "variables.maxHp" },
                              ],
                            },
                            100,
                          ],
                        },
                      ],
                    },
                  },
                },
              },
              hpBadge: {
                type: "object",
                scope: "context",
                computed: {
                  value: {
                    text: "OK",
                    colorId: "green",
                  },
                },
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("rejects the reserved __proto__ variable id", () => {
    const variables = Object.fromEntries([
      [
        "__proto__",
        {
          type: "number",
          scope: "context",
          default: 1,
        },
      ],
    ]);

    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            variables,
          },
        }),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/variables",
          keyword: "propertyNames",
          params: {
            propertyName: "__proto__",
          },
        }),
      ]),
    );
  });

  it("rejects malformed computed expression operators and operands", () => {
    const invalidExpressions = [
      {
        unknown: [1],
      },
      {
        add: [1],
      },
      {
        add: [1, 2],
        mul: [3, 4],
      },
      [],
    ];

    invalidExpressions.forEach((expr) => {
      expect(
        validateProjectData(
          createMinimalProjectData({
            resources: {
              variables: {
                result: {
                  type: "number",
                  scope: "context",
                  computed: {
                    expr,
                  },
                },
              },
            },
          }),
        ),
      ).toBe(false);
    });
  });

  it("rejects computed variables with top-level defaults", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            variables: {
              hpPercent: {
                type: "number",
                scope: "context",
                default: 0,
                computed: {
                  expr: 80,
                },
              },
            },
          },
        }),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/variables/hpPercent",
          keyword: "not",
        }),
      ]),
    );
  });

  it("rejects string expression computed branch conditions", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            variables: {
              trustState: {
                type: "string",
                scope: "context",
                computed: {
                  branches: [
                    {
                      when: "variables.trust >= 70",
                      expr: "trusted",
                    },
                  ],
                  default: {
                    expr: "guarded",
                  },
                },
              },
            },
          },
        }),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath:
            "/resources/variables/trustState/computed/branches/0/when",
          keyword: "oneOf",
        }),
      ]),
    );
  });

  it("rejects function calls and malformed computed branch conditions", () => {
    const invalidConditions = [
      {
        call: "now",
      },
      {
        type: 1,
        path: "variables.trust",
      },
      {
        eq: [{ var: "variables.trust" }],
      },
    ];

    invalidConditions.forEach((when) => {
      expect(
        validateProjectData(
          createMinimalProjectData({
            resources: {
              variables: {
                trustState: {
                  type: "string",
                  scope: "context",
                  computed: {
                    branches: [
                      {
                        when,
                        expr: "trusted",
                      },
                    ],
                    default: {
                      expr: "guarded",
                    },
                  },
                },
              },
            },
          }),
        ),
      ).toBe(false);
    });
  });

  it("rejects computed branches without explicit defaults", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            variables: {
              hpState: {
                type: "string",
                scope: "context",
                computed: {
                  branches: [
                    {
                      when: {
                        lte: [{ var: "variables.hp" }, 0],
                      },
                      expr: "down",
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          instancePath: "/resources/variables/hpState/computed",
        }),
      ]),
    );
  });

  it("accepts boolean and number achievement resources", () => {
    expect(
      validateProjectData(
        createMinimalProjectData({
          resources: {
            achievements: {
              completeChapter: {
                type: "boolean",
                name: "Chapter Complete",
                description: "Complete the chapter.",
              },
              findEndings: {
                type: "number",
                target: 5,
                name: "Every Ending",
                description: "Find every ending.",
              },
            },
          },
        }),
      ),
    ).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("enforces achievement target rules", () => {
    const numberWithoutTarget = createMinimalProjectData({
      resources: {
        achievements: {
          findEndings: {
            type: "number",
            name: "Every Ending",
            description: "Find every ending.",
          },
        },
      },
    });
    const booleanWithTarget = createMinimalProjectData({
      resources: {
        achievements: {
          completeChapter: {
            type: "boolean",
            target: 1,
            name: "Chapter Complete",
            description: "Complete the chapter.",
          },
        },
      },
    });

    expect(validateProjectData(numberWithoutTarget)).toBe(false);
    expect(validateProjectData(booleanWithTarget)).toBe(false);
  });

  it("accepts achievement authored actions", () => {
    expect(
      validateSystemActions({
        completeAchievement: {
          resourceId: "completeChapter",
        },
        setAchievementProgress: {
          resourceId: "findEndings",
          current: "${variables.endingsFound}",
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it("accepts achievement actions on story lines", () => {
    const projectData = createMinimalProjectData({
      resources: {
        achievements: {
          completeChapter: {
            type: "boolean",
            name: "Chapter Complete",
            description: "Complete the chapter.",
          },
          findEndings: {
            type: "number",
            target: 5,
            name: "Every Ending",
            description: "Find every ending.",
          },
        },
      },
    });
    projectData.story.scenes.scene1.sections.section1.lines[0].actions = {
      completeAchievement: {
        resourceId: "completeChapter",
      },
      setAchievementProgress: {
        resourceId: "findEndings",
        current: 2,
      },
    };

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts the singleton image gallery and all authored gallery actions", () => {
    const projectData = createMinimalProjectData({
      resources: {
        images: {
          festivalDay: {
            fileId: "festival-day.webp",
            width: 1920,
            height: 1080,
          },
          festivalNight: {
            fileId: "festival-night.webp",
            width: 1920,
            height: 1080,
          },
        },
        imageGallery: {
          pageSize: 1,
          groups: [
            {
              id: "festival",
              variants: [
                {
                  id: "day",
                  imageId: "festivalDay",
                },
                {
                  id: "night",
                  imageId: "festivalNight",
                },
              ],
            },
          ],
        },
      },
    });
    projectData.story.scenes.scene1.sections.section1.lines[0].actions = {
      showImageGalleryVariant: {
        groupId: "festival",
        variantId: "day",
      },
      moveToPreviousImageGalleryVariant: {},
      moveToNextImageGalleryVariant: {},
      clearImageGallerySelection: {},
      moveToImageGalleryPage: {
        pageIndex: 0,
      },
      moveToNextImageGalleryPage: {},
      moveToPreviousImageGalleryPage: {},
    };

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it("accepts an empty singleton image gallery", () => {
    const projectData = createMinimalProjectData({
      resources: {
        imageGallery: {
          pageSize: 8,
          groups: [],
        },
      },
    });

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    ["zero page size", { pageSize: 0, groups: [] }],
    ["fractional page size", { pageSize: 1.5, groups: [] }],
    ["missing groups", { pageSize: 1 }],
    [
      "empty group ID",
      {
        pageSize: 1,
        groups: [
          {
            id: "",
            variants: [{ id: "default", imageId: "galleryImage" }],
          },
        ],
      },
    ],
    [
      "empty variants",
      {
        pageSize: 1,
        groups: [{ id: "galleryGroup", variants: [] }],
      },
    ],
    [
      "empty variant ID",
      {
        pageSize: 1,
        groups: [
          {
            id: "galleryGroup",
            variants: [{ id: "", imageId: "galleryImage" }],
          },
        ],
      },
    ],
    [
      "empty image ID",
      {
        pageSize: 1,
        groups: [
          {
            id: "galleryGroup",
            variants: [{ id: "default", imageId: "" }],
          },
        ],
      },
    ],
    ["unknown gallery property", { pageSize: 1, groups: [], unknown: true }],
    [
      "unknown group property",
      {
        pageSize: 1,
        groups: [
          {
            id: "galleryGroup",
            variants: [{ id: "default", imageId: "galleryImage" }],
            unknown: true,
          },
        ],
      },
    ],
    [
      "unknown variant property",
      {
        pageSize: 1,
        groups: [
          {
            id: "galleryGroup",
            variants: [
              {
                id: "default",
                imageId: "galleryImage",
                unknown: true,
              },
            ],
          },
        ],
      },
    ],
  ])("rejects an image gallery with %s", (_label, imageGallery) => {
    const projectData = createMinimalProjectData({
      resources: {
        imageGallery,
      },
    });

    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it("accepts every image gallery system action payload", () => {
    expect(
      validateSystemActions({
        showImageGalleryVariant: {
          groupId: "festival",
          variantId: "night",
        },
        moveToPreviousImageGalleryVariant: {},
        moveToNextImageGalleryVariant: {},
        clearImageGallerySelection: {},
        moveToImageGalleryPage: {
          pageIndex: "_event.pageIndex",
        },
        moveToNextImageGalleryPage: {},
        moveToPreviousImageGalleryPage: {},
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();

    expect(
      validateSystemActions({
        showImageGalleryVariant: {
          groupId: "festival",
        },
        moveToImageGalleryPage: {
          pageIndex: 0,
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it.each([
    ["a missing group ID", { showImageGalleryVariant: {} }],
    ["an empty group ID", { showImageGalleryVariant: { groupId: "" } }],
    [
      "an empty variant ID",
      {
        showImageGalleryVariant: {
          groupId: "festival",
          variantId: "",
        },
      },
    ],
    [
      "an unknown selection property",
      {
        showImageGalleryVariant: {
          groupId: "festival",
          unknown: true,
        },
      },
    ],
    ["a missing page index", { moveToImageGalleryPage: {} }],
    ["a negative page index", { moveToImageGalleryPage: { pageIndex: -1 } }],
    ["a fractional page index", { moveToImageGalleryPage: { pageIndex: 1.5 } }],
    [
      "an unknown empty-action property",
      { moveToNextImageGalleryPage: { unknown: true } },
    ],
  ])("rejects an image gallery system action with %s", (_label, actions) => {
    expect(validateSystemActions(actions)).toBe(false);
    expect(validateSystemActions.errors).not.toBeNull();
  });

  it("accepts the singleton music room and every authored music-room action", () => {
    const projectData = createMinimalProjectData({
      resources: {
        images: {
          cover: { fileId: "cover.png", width: 512, height: 512 },
        },
        sounds: {
          theme: { fileId: "theme.ogg" },
        },
        musicRoom: {
          pageSize: 8,
          tracks: [
            {
              id: "theme",
              soundId: "theme",
              title: "Theme",
              artist: "Composer",
              album: "OST",
              description: "Main theme",
              coverImageId: "cover",
            },
          ],
        },
      },
    });
    projectData.story.scenes.scene1.sections.section1.lines[0].actions = {
      playMusicRoomTrack: { trackId: "theme" },
      playMusicRoom: {},
      pauseMusicRoom: {},
      stopMusicRoom: {},
      seekMusicRoom: { positionMs: 1000 },
      playPreviousMusicRoomTrack: {},
      playNextMusicRoomTrack: {},
      clearMusicRoomSelection: {},
      moveToMusicRoomPage: { pageIndex: 0 },
      moveToNextMusicRoomPage: {},
      moveToPreviousMusicRoomPage: {},
    };

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    ["zero page size", { pageSize: 0, tracks: [] }],
    ["missing tracks", { pageSize: 1 }],
    [
      "empty required metadata",
      {
        pageSize: 1,
        tracks: [{ id: "theme", soundId: "theme", title: "" }],
      },
    ],
    [
      "an unknown track property",
      {
        pageSize: 1,
        tracks: [
          {
            id: "theme",
            soundId: "theme",
            title: "Theme",
            unknown: true,
          },
        ],
      },
    ],
  ])("rejects a music room with %s", (_label, musicRoom) => {
    const projectData = createMinimalProjectData({
      resources: { musicRoom },
    });
    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it("accepts templated music-room action values and rejects malformed payloads", () => {
    expect(
      validateSystemActions({
        playMusicRoomTrack: { trackId: "${variables.trackId}" },
        seekMusicRoom: { positionMs: "_event.positionMs" },
        moveToMusicRoomPage: { pageIndex: "_event.pageIndex" },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();

    for (const actions of [
      { playMusicRoomTrack: {} },
      { seekMusicRoom: { positionMs: -1 } },
      { moveToMusicRoomPage: { pageIndex: 1.5 } },
      { pauseMusicRoom: { unknown: true } },
    ]) {
      expect(validateSystemActions(actions)).toBe(false);
      expect(validateSystemActions.errors).not.toBeNull();
    }
  });

  it("accepts the singleton scene replay and every authored replay action", () => {
    const projectData = createMinimalProjectData({
      resources: {
        images: {
          memory: {
            fileId: "memory.png",
            width: 320,
            height: 180,
          },
        },
        sceneReplay: {
          pageSize: 4,
          replays: [
            {
              sceneId: "scene1",
              title: "Memory",
              thumbnailImageId: "memory",
              initialVariables: {
                routeName: "replay",
              },
            },
          ],
        },
      },
    });
    projectData.story.scenes.scene1.sections.section1.lines = [
      {
        id: "line1",
        actions: { startSceneReplay: { sceneId: "scene1" } },
      },
      {
        id: "line2",
        actions: {
          finishSceneReplay: {},
          moveToSceneReplayPage: { pageIndex: 0 },
          moveToNextSceneReplayPage: {},
          moveToPreviousSceneReplayPage: {},
        },
      },
      { id: "line3", actions: { exitSceneReplay: {} } },
    ];

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    ["zero page size", { pageSize: 0, replays: [] }],
    ["missing replays", { pageSize: 1 }],
    [
      "empty required metadata",
      {
        pageSize: 1,
        replays: [
          {
            sceneId: "",
            title: "Memory",
            thumbnailImageId: "memory",
          },
        ],
      },
    ],
    [
      "an unknown replay property",
      {
        pageSize: 1,
        replays: [
          {
            sceneId: "scene1",
            title: "Memory",
            thumbnailImageId: "memory",
            layoutId: "forbidden",
          },
        ],
      },
    ],
  ])("rejects a scene replay with %s", (_label, sceneReplay) => {
    const projectData = createMinimalProjectData({
      resources: { sceneReplay },
    });
    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it("accepts templated replay action values and rejects malformed payloads", () => {
    expect(
      validateSystemActions({
        startSceneReplay: { sceneId: "${variables.sceneId}" },
        finishSceneReplay: {},
        moveToSceneReplayPage: { pageIndex: "_event.pageIndex" },
        moveToNextSceneReplayPage: {},
        moveToPreviousSceneReplayPage: {},
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
    expect(validateSystemActions({ exitSceneReplay: {} })).toBe(true);
    expect(validateSystemActions.errors).toBeNull();

    for (const actions of [
      { startSceneReplay: {} },
      { startSceneReplay: { sceneId: "" } },
      { moveToSceneReplayPage: { pageIndex: -1 } },
      { moveToNextSceneReplayPage: { unknown: true } },
      { finishSceneReplay: { unknown: true } },
    ]) {
      expect(validateSystemActions(actions)).toBe(false);
      expect(validateSystemActions.errors).not.toBeNull();
    }
  });

  it("accepts reusable audio transition and update resources selected by canonical BGM", () => {
    const projectData = createMinimalProjectData({
      resources: {
        sounds: { theme: { fileId: "theme.ogg" } },
        audioEffects: {
          crossfade: {
            name: "Crossfade",
            type: "transition",
            prev: {
              volume: {
                initialValue: 90,
                keyframes: [
                  {
                    value: 40,
                    delay: 100,
                    duration: 200,
                    easing: "easeOutSine",
                  },
                  { value: 0, duration: 400, easing: "easeInOutSine" },
                ],
              },
            },
            next: {
              volume: {
                initialValue: 10,
                keyframes: [
                  { value: 60, duration: 300 },
                  { value: 100, duration: 600 },
                ],
              },
            },
          },
          smooth: {
            type: "update",
            tween: {
              volume: {
                initialValue: 90,
                keyframes: [
                  {
                    startValue: 75,
                    value: 50,
                    duration: 500,
                  },
                ],
              },
              pan: {
                initialValue: -0.5,
                keyframes: [
                  { value: 0, duration: 100 },
                  { value: 0.5, duration: 400 },
                ],
              },
              playbackRate: {
                initialValue: 1.25,
                keyframes: [{ value: 0.75, duration: 250 }],
              },
            },
          },
        },
      },
    });
    projectData.story.scenes.scene1.sections.section1.lines[0].actions.bgm = {
      audioEffects: {
        resourceId: "crossfade",
        playback: { speed: 2 },
      },
      sounds: [{ id: "main", resourceId: "theme" }],
    };

    expect(validateProjectData(projectData)).toBe(true);
    expect(validateProjectData.errors).toBeNull();
  });

  it.each([
    ["volume", -0.01, 50, undefined],
    ["volume", 100.01, 50, false],
    ["pan", -1.01, 0, undefined],
    ["pan", 1.01, 0, false],
    ["playbackRate", -0.01, 1, undefined],
  ])(
    "rejects an absolute %s numeric keyframe with startValue %s",
    (property, startValue, value, relative) => {
      const keyframe = {
        startValue,
        value,
        duration: 100,
        ...(relative === undefined ? {} : { relative }),
      };

      expect(
        validateProjectData(createAudioUpdateProjectData(property, [keyframe])),
      ).toBe(false);
      expect(validateProjectData.errors).not.toBeNull();
    },
  );

  it.each([
    ["volume", -0.01],
    ["volume", 100.01],
    ["pan", -1.01],
    ["pan", 1.01],
    ["playbackRate", -0.01],
  ])("rejects an out-of-range %s initialValue %s", (property, initialValue) => {
    expect(
      validateProjectData(
        createAudioUpdateProjectData(
          property,
          [
            {
              value: property === "volume" ? 50 : property === "pan" ? 0 : 1,
              duration: 100,
            },
          ],
          initialValue,
        ),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it.each([
    ["volume", -0.01, 50],
    ["volume", 100.01, 50],
    ["pan", -1.01, 0],
    ["pan", 1.01, 0],
    ["playbackRate", -0.01, 1],
  ])(
    "rejects an out-of-range absolute numeric %s keyframe value %s",
    (property, value, finalValue) => {
      expect(
        validateProjectData(
          createAudioUpdateProjectData(property, [
            { value, duration: 50 },
            { value: finalValue, duration: 50 },
          ]),
        ),
      ).toBe(false);
      expect(validateProjectData.errors).not.toBeNull();
    },
  );

  it.each([
    ["volume", 0, 50],
    ["volume", 100, 50],
    ["pan", -1, 0],
    ["pan", 1, 0],
    ["playbackRate", 0, 1],
  ])(
    "accepts the absolute %s startValue boundary %s",
    (property, startValue, value) => {
      expect(
        validateProjectData(
          createAudioUpdateProjectData(property, [
            { startValue, value, duration: 100 },
          ]),
        ),
      ).toBe(true);
      expect(validateProjectData.errors).toBeNull();
    },
  );

  it.each([
    ["volume", -500, 500, 50],
    ["pan", -5, 5, 0],
    ["playbackRate", -5, 5, 1],
  ])(
    "accepts unbounded relative %s deltas before the absolute endpoint",
    (property, startValue, value, finalValue) => {
      expect(
        validateProjectData(
          createAudioUpdateProjectData(property, [
            { startValue, value, duration: 50, relative: true },
            { value: finalValue, duration: 50 },
          ]),
        ),
      ).toBe(true);
      expect(validateProjectData.errors).toBeNull();
    },
  );

  it("rejects the legacy target keyframe token", () => {
    expect(
      validateProjectData(
        createAudioUpdateProjectData("volume", [
          { value: "target", duration: 100 },
        ]),
      ),
    ).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it("rejects legacy audio effect naming, legacy BGM selection, and invalid resources", () => {
    expect(
      validatePresentationActions({
        bgm: {
          resourceId: "theme",
          audioEffects: { resourceId: "crossfade" },
        },
      }),
    ).toBe(false);

    expect(
      validatePresentationActions({
        bgm: {
          animations: { resourceId: "crossfade" },
          sounds: [{ id: "main", resourceId: "theme" }],
        },
      }),
    ).toBe(false);

    const legacyNamedProjectData = createMinimalProjectData({
      resources: {
        audioAnimations: {
          crossfade: {
            type: "transition",
            next: {
              volume: { keyframes: [{ value: 100, duration: 100 }] },
            },
          },
        },
      },
    });
    expect(validateProjectData(legacyNamedProjectData)).toBe(false);

    const projectData = createMinimalProjectData({
      resources: {
        audioEffects: {
          invalid: {
            type: "update",
            prev: {
              volume: { keyframes: [{ value: 0, duration: 100 }] },
            },
          },
        },
      },
    });
    expect(validateProjectData(projectData)).toBe(false);
    expect(validateProjectData.errors).not.toBeNull();
  });

  it.each([
    ["setDialogueTextSpeed", "value", "${variables.textSpeed}"],
    ["setAutoForwardDelay", "value", "${variables.autoDelay}"],
    ["setAutoForwardSpeed", "value", "${variables.autoSpeed}"],
    ["setSkipUnseenText", "value", "${variables.skipUnseen}"],
    ["setSkipTransitionsAndAnimations", "value", "${variables.skipAnimations}"],
    ["setSoundVolume", "value", "${variables.soundVolume}"],
    ["setMusicVolume", "value", "${variables.musicVolume}"],
    ["setMuteAll", "value", "${variables.muted}"],
    ["setSaveLoadPagination", "value", "${variables.page}"],
  ])("accepts a complete binding for %s", (action, field, binding) => {
    expect(validateSystemActions({ [action]: { [field]: binding } })).toBe(
      true,
    );
    expect(validateSystemActions.errors).toBeNull();
  });

  it("accepts complete bindings in nested line settings", () => {
    expect(
      validateSystemActions({
        setNextLineConfig: {
          manual: {
            enabled: "${variables.manualEnabled}",
            requireLineCompleted: "${variables.requireComplete}",
          },
          auto: {
            enabled: "${variables.autoEnabled}",
            delay: "${variables.autoDelay}",
          },
        },
      }),
    ).toBe(true);
    expect(validateSystemActions.errors).toBeNull();
  });

  it.each([
    { setMusicVolume: { value: "Volume ${variables.musicVolume}" } },
    { setMuteAll: { value: "${variables.muted} extra" } },
    { setAutoForwardSpeed: { value: 101 } },
    { setSaveLoadPagination: { value: 0 } },
  ])("rejects an invalid settings value %#", (actions) => {
    expect(validateSystemActions(actions)).toBe(false);
    expect(validateSystemActions.errors).not.toBeNull();
  });
});
