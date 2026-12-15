import { parseAndRender } from "jempl";
import { interpolateDialogueText } from "../dialogueText.js";
import {
  createSequentialActionsExecutor,
  formatDate,
  getOwnProperty,
  hasRenderableDialogueCharacterSprite,
  resolveCharacterDisplayName,
} from "../util.js";
import { GLOBAL_RUNTIME_DEFAULTS } from "../runtimeFields.js";
import {
  DEFAULT_VISUAL_LAYER,
  VISUAL_LAYER,
  VISUAL_LAYER_VALUES,
} from "../renderLayers.js";
import {
  createAudioRenderId,
  getBgmSounds,
  resolveBgmSoundRenderIds,
} from "../audioIds.js";
import {
  clampAudioPan,
  composeAudioVolume,
  getBgmChannelMix,
  resolveSoundBoundaryEffect,
} from "../resolveAudioEffects.js";

const jemplFunctions = {
  __arrayOrEmpty: (value) => (Array.isArray(value) ? value : []),
  objectValues: (obj) =>
    Object.entries(obj).map(([id, value]) => ({ id, ...value })),
  formatDate,
};

const LOOP_DIRECTIVE_RE =
  /^\$for\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*,\s*([A-Za-z_][A-Za-z0-9_]*))?\s+in\s+(.+?)(?::)?$/;

const normalizeLoopSource = (directive) => {
  const loopMatch = LOOP_DIRECTIVE_RE.exec(directive);
  if (!loopMatch) {
    return null;
  }

  const [, itemName, indexName, sourceExpression] = loopMatch;
  return `${itemName}${
    indexName ? `, ${indexName}` : ""
  } in __arrayOrEmpty(${sourceExpression.trim()})`;
};

const normalizeLoopDirectives = (node) => {
  if (Array.isArray(node)) {
    return node.map((item) => {
      if (
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        Object.keys(item).length !== 1
      ) {
        return normalizeLoopDirectives(item);
      }

      const [key] = Object.keys(item);
      const normalizedLoop = normalizeLoopSource(key);
      if (!normalizedLoop) {
        return normalizeLoopDirectives(item);
      }

      const normalizedKey = `$for ${normalizedLoop}`;
      const loopTemplate = Array.isArray(item[key]) ? item[key] : [];
      return {
        [normalizedKey]: normalizeLoopDirectives(loopTemplate),
      };
    });
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      key === "$each" && typeof value === "string"
        ? (normalizeLoopSource(`$for ${value}`) ?? value)
        : normalizeLoopDirectives(value),
    ]),
  );
};

const LAYOUT_ELEMENT_LIST_KEYS = ["children", "elements"];

const isHiddenLoopItem = (item) =>
  !!item &&
  typeof item === "object" &&
  !Array.isArray(item) &&
  Object.keys(item).length === 0;

// jempl renders each item of a loop whose `$when` is false as an empty
// object. In an element list that is not an element: Route Graphics cannot
// parse it, and its parent container then fails with "Width or height is
// missing". Drop these items from element lists, copying only what changes.
const removeHiddenLoopItems = (node) => {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return node;
  }

  let result = node;
  for (const key of LAYOUT_ELEMENT_LIST_KEYS) {
    const list = node[key];
    if (!Array.isArray(list)) {
      continue;
    }

    const nextList = list
      .filter((item) => !isHiddenLoopItem(item))
      .map(removeHiddenLoopItems);
    const changed =
      nextList.length !== list.length ||
      nextList.some((item, index) => item !== list[index]);
    if (changed) {
      if (result === node) {
        result = { ...node };
      }
      result[key] = nextList;
    }
  }
  return result;
};

const renderLayoutTemplate = (template, templateData) => {
  const options = { functions: jemplFunctions };
  return removeHiddenLoopItems(
    parseAndRender(normalizeLoopDirectives(template), templateData, options),
  );
};

const assertSupportedAnimationType = ({
  animationType,
  animationId,
  animationPath,
}) => {
  if (animationType === undefined) {
    return;
  }

  if (animationType === "update" || animationType === "transition") {
    return;
  }

  throw new Error(
    `[${animationPath}] Animation "${animationId}" has unsupported type "${animationType}". Use "update" or "transition".`,
  );
};

const createAnimationInstance = ({
  id,
  targetId,
  animation,
  playback,
  animationPath = "animation",
}) => {
  const normalized = structuredClone(animation);
  assertSupportedAnimationType({
    animationType: normalized.type,
    animationId: id,
    animationPath,
  });
  // Route Graphics rejects a transition without any surface, so the engine
  // must not emit one; fail at the authored selection instead of mid-render.
  if (
    normalized.type === "transition" &&
    normalized.prev === undefined &&
    normalized.next === undefined &&
    normalized.mask === undefined
  ) {
    throw new Error(
      `[${animationPath}] Animation "${id}" of type "transition" must define prev, next, or mask.`,
    );
  }
  delete normalized.name;
  delete normalized.playback;
  normalized.id = id;
  normalized.targetId = targetId;
  if (playback !== undefined) {
    const normalizedPlayback = normalizeAnimationPlayback(
      playback,
      `${animationPath}.playback`,
    );
    if (normalizedPlayback !== undefined) {
      const authoredDurationMs =
        normalizedPlayback.loop === true
          ? getAuthoredAnimationDurationMs(normalized)
          : null;

      if (normalizedPlayback.loop === true && normalized.type !== "update") {
        throw new Error(
          `[${animationPath}.playback] playback.loop is only supported for type "update".`,
        );
      }
      if (
        normalizedPlayback.loop === true &&
        normalized.complete !== undefined
      ) {
        throw new Error(
          `[${animationPath}.playback] animation.complete is not allowed when playback.loop is true because a loop never completes.`,
        );
      }
      if (normalizedPlayback.loop === true) {
        assertWellFormedLoopingKeyframeDurations(normalized, animationPath);
      }
      if (normalizedPlayback.loop === true && authoredDurationMs === 0) {
        return null;
      }
      if (
        normalizedPlayback.loop === true &&
        (!Number.isFinite(authoredDurationMs) || authoredDurationMs <= 0)
      ) {
        throw new Error(
          `[${animationPath}.playback] playback.loop requires an animation with a finite duration greater than 0.`,
        );
      }
      normalized.playback = normalizedPlayback;
    }
  }
  return normalized;
};

const getAnimationType = (
  animation,
  { animationId = "animation", animationPath = "animation" } = {},
) => {
  if (!animation || typeof animation !== "object" || Array.isArray(animation)) {
    return undefined;
  }

  if (typeof animation.type !== "string") {
    return undefined;
  }

  assertSupportedAnimationType({
    animationType: animation.type,
    animationId,
    animationPath,
  });

  return animation.type;
};

const resolveAnimationResourceId = (animationDef) => {
  if (typeof animationDef === "string") {
    return animationDef;
  }

  if (
    !animationDef ||
    typeof animationDef !== "object" ||
    Array.isArray(animationDef)
  ) {
    return undefined;
  }

  return animationDef.resourceId;
};

const resolveAnimationPlayback = (animationDef) => {
  if (
    !animationDef ||
    typeof animationDef !== "object" ||
    Array.isArray(animationDef)
  ) {
    return undefined;
  }

  return animationDef.playback;
};

const normalizeAnimationPlayback = (
  playback,
  animationPath = "animation.playback",
) => {
  if (playback === undefined) {
    return undefined;
  }

  if (!playback || typeof playback !== "object" || Array.isArray(playback)) {
    throw new Error(`[${animationPath}] playback must be an object.`);
  }

  if (
    playback.continuity !== undefined &&
    playback.continuity !== "render" &&
    playback.continuity !== "persistent"
  ) {
    throw new Error(
      `[${animationPath}] playback.continuity must be "render" or "persistent".`,
    );
  }

  if (
    playback.speed !== undefined &&
    (typeof playback.speed !== "number" ||
      !Number.isFinite(playback.speed) ||
      playback.speed <= 0)
  ) {
    throw new Error(
      `[${animationPath}] playback.speed must be a finite number greater than 0.`,
    );
  }

  if (playback.loop !== undefined && typeof playback.loop !== "boolean") {
    throw new Error(`[${animationPath}] playback.loop must be a boolean.`);
  }

  const normalized = {};

  if (playback.continuity !== undefined) {
    normalized.continuity = playback.continuity;
  }

  if (playback.speed !== undefined && playback.speed !== 1) {
    normalized.speed = playback.speed;
  }

  if (playback.loop === true) {
    normalized.loop = true;
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

const getAnimationPlaybackSpeed = (animationInstance) => {
  const speed = animationInstance?.playback?.speed;
  return typeof speed === "number" && Number.isFinite(speed) && speed > 0
    ? speed
    : 1;
};

const hasOwnProperty = (value, key) =>
  Object.prototype.hasOwnProperty.call(value, key);

const getAuthoredAlpha = (value = {}) => {
  if (hasOwnProperty(value, "alpha") && typeof value.alpha === "number") {
    return value.alpha;
  }

  return hasOwnProperty(value, "opacity") && typeof value.opacity === "number"
    ? value.opacity
    : undefined;
};

const isPersistentAnimationInstance = (animationInstance) =>
  animationInstance?.playback?.continuity === "persistent";

const sortObjectKeysDeep = (value) => {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeysDeep);
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.keys(value)
    .sort()
    .reduce((sorted, key) => {
      sorted[key] = sortObjectKeysDeep(value[key]);
      return sorted;
    }, {});
};

export const getPersistentAnimationContinuationKey = (animationInstance) => {
  if (
    !animationInstance ||
    typeof animationInstance !== "object" ||
    Array.isArray(animationInstance)
  ) {
    return null;
  }

  const normalized = structuredClone(animationInstance);
  if (normalized.playback) {
    delete normalized.playback.continuity;
    if (normalized.playback.speed === 1) {
      delete normalized.playback.speed;
    }
    if (Object.keys(normalized.playback).length === 0) {
      delete normalized.playback;
    }
  }
  return JSON.stringify(sortObjectKeysDeep(normalized));
};

export const collectPersistentAnimationContinuations = (animations = []) =>
  animations
    .filter((animationInstance) =>
      isPersistentAnimationInstance(animationInstance),
    )
    .map((animationInstance) => structuredClone(animationInstance));

const getFiniteDurationMs = (value) =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

// Mirrors the Route Graphics tween timing model: a property plays its
// keyframes (each preceded by its own delay) sequentially, or a single
// auto-resolved clip preceded by the auto delay. The schema and renderer
// reject authoring both at once, so the branches are mutually exclusive here.
const getTweenPropertyDurationMs = (tweenProperty) => {
  if (
    !tweenProperty ||
    typeof tweenProperty !== "object" ||
    Array.isArray(tweenProperty)
  ) {
    return 0;
  }

  if (tweenProperty.auto !== undefined) {
    const auto = tweenProperty.auto;
    return (
      getFiniteDurationMs(auto?.delay) + getFiniteDurationMs(auto?.duration)
    );
  }

  if (!Array.isArray(tweenProperty.keyframes)) {
    return 0;
  }

  return tweenProperty.keyframes.reduce((total, keyframe) => {
    return (
      total +
      getFiniteDurationMs(keyframe?.delay) +
      getFiniteDurationMs(keyframe?.duration)
    );
  }, 0);
};

const getTweenDurationMs = (tween) => {
  if (!tween || typeof tween !== "object" || Array.isArray(tween)) {
    return 0;
  }

  return Object.values(tween).reduce((maxDuration, tweenProperty) => {
    return Math.max(maxDuration, getTweenPropertyDurationMs(tweenProperty));
  }, 0);
};

// A mask may be authored as one object or an array; the renderer normalizes
// both to an array, where the progress tracks run in parallel.
const getMaskProgressDurationMs = (mask) => {
  if (Array.isArray(mask)) {
    return mask.reduce(
      (maxDuration, maskItem) =>
        Math.max(maxDuration, getMaskProgressDurationMs(maskItem)),
      0,
    );
  }

  if (!mask || typeof mask !== "object") {
    return 0;
  }

  return getTweenPropertyDurationMs(mask.progress);
};

const getAuthoredAnimationDurationMs = (animationInstance) =>
  Math.max(
    getTweenDurationMs(animationInstance?.tween),
    getTweenDurationMs(animationInstance?.prev?.tween),
    getTweenDurationMs(animationInstance?.next?.tween),
    getMaskProgressDurationMs(animationInstance?.mask),
  );

const getAnimationTimelineKeyframeLists = (animationInstance) => {
  const keyframeLists = [];

  const tweens = [
    ["tween", animationInstance?.tween],
    ["prev.tween", animationInstance?.prev?.tween],
    ["next.tween", animationInstance?.next?.tween],
  ];
  for (const [tweenLabel, tween] of tweens) {
    if (!tween || typeof tween !== "object" || Array.isArray(tween)) {
      continue;
    }

    for (const [propertyLabel, tweenProperty] of Object.entries(tween)) {
      if (Array.isArray(tweenProperty?.keyframes)) {
        keyframeLists.push([
          `${tweenLabel}.${propertyLabel}.keyframes`,
          tweenProperty.keyframes,
        ]);
      }
    }
  }

  const maskProgressKeyframes = animationInstance?.mask?.progress?.keyframes;
  if (Array.isArray(maskProgressKeyframes)) {
    keyframeLists.push(["mask.progress.keyframes", maskProgressKeyframes]);
  }

  return keyframeLists;
};

const isWellFormedKeyframeDuration = (duration) =>
  typeof duration === "number" && Number.isFinite(duration) && duration >= 0;

const assertWellFormedLoopingKeyframeDurations = (
  animationInstance,
  animationPath,
) => {
  for (const [keyframesLabel, keyframes] of getAnimationTimelineKeyframeLists(
    animationInstance,
  )) {
    keyframes.forEach((keyframe, index) => {
      const duration = keyframe?.duration;
      if (!isWellFormedKeyframeDuration(duration)) {
        throw new Error(
          `[${animationPath}.playback] playback.loop requires every keyframe duration to be a finite number of at least 0, but ${keyframesLabel}[${index}].duration is ${String(duration)}.`,
        );
      }
    });
  }
};

export const getAnimationInstanceDurationMs = (animationInstance) => {
  if (
    !animationInstance ||
    typeof animationInstance !== "object" ||
    Array.isArray(animationInstance)
  ) {
    return 0;
  }

  if (animationInstance.playback?.loop === true) {
    return Number.POSITIVE_INFINITY;
  }

  const authoredDurationMs = getAuthoredAnimationDurationMs(animationInstance);
  return authoredDurationMs / getAnimationPlaybackSpeed(animationInstance);
};

const hasLoopingAnimationInstance = (animationInstances) =>
  animationInstances.some(
    (animationInstance) => animationInstance?.playback?.loop === true,
  );

const hasPersistentAnimationContinuation = ({
  animationInstances,
  activePersistentAnimations,
}) => {
  if (
    !Array.isArray(animationInstances) ||
    animationInstances.length === 0 ||
    !Array.isArray(activePersistentAnimations) ||
    activePersistentAnimations.length === 0
  ) {
    return false;
  }

  const activeContinuationKeys = new Set(
    activePersistentAnimations
      .map(getPersistentAnimationContinuationKey)
      .filter(Boolean),
  );

  return animationInstances.some((animationInstance) => {
    if (!isPersistentAnimationInstance(animationInstance)) {
      return false;
    }

    const continuationKey =
      getPersistentAnimationContinuationKey(animationInstance);
    return continuationKey
      ? activeContinuationKeys.has(continuationKey)
      : false;
  });
};

const shouldEmitAnimationSelection = ({
  animationInstances,
  isLineCompleted,
  skipTransitionsAndAnimations,
  activePersistentAnimations,
  restoredPersistentAnimations,
  isAuthoredOnCurrentLine = true,
}) => {
  if (
    !Array.isArray(animationInstances) ||
    animationInstances.length === 0 ||
    skipTransitionsAndAnimations
  ) {
    return false;
  }

  if (hasLoopingAnimationInstance(animationInstances)) {
    return true;
  }

  if (isAuthoredOnCurrentLine && !isLineCompleted) {
    return true;
  }

  if (
    hasPersistentAnimationContinuation({
      animationInstances,
      activePersistentAnimations,
    })
  ) {
    return true;
  }

  if (!isAuthoredOnCurrentLine) {
    return hasPersistentAnimationContinuation({
      animationInstances,
      activePersistentAnimations: restoredPersistentAnimations,
    });
  }

  return false;
};

const isItemAnimationAuthoredOnCurrentLine = (
  currentLineActions,
  actionKey,
  itemId,
  itemIndex,
  currentItems,
) => {
  if (currentLineActions === undefined) {
    return true;
  }

  const occurrenceIndex = currentItems
    .slice(0, itemIndex)
    .filter((item) => item?.id === itemId).length;
  const authoredItem = currentLineActions?.[actionKey]?.items
    ?.filter((item) => item?.id === itemId)
    .at(occurrenceIndex);
  return hasOwnProperty(authoredItem ?? {}, "animations");
};

const hasLegacyAnimationLifecycleConfig = (animationsDef) => {
  if (
    !animationsDef ||
    typeof animationsDef !== "object" ||
    Array.isArray(animationsDef)
  ) {
    return false;
  }

  return ["in", "out", "update"].some(
    (key) => animationsDef[key] !== undefined,
  );
};

const assertNoLegacyAnimationLifecycleConfig = (
  animationsDef,
  animationPath,
) => {
  if (!hasLegacyAnimationLifecycleConfig(animationsDef)) {
    return;
  }

  throw new Error(
    `[${animationPath}] Legacy animations.in/out/update is no longer supported. Use a single animations.resourceId reference.`,
  );
};

const createAnimationInstanceIfPossible = ({
  resources,
  animationId,
  playback,
  instanceId,
  targetId,
  animationPath = "animation",
}) => {
  if (!animationId || !targetId) {
    return false;
  }

  const animation = getOwnProperty(resources?.animations, animationId);
  if (!animation) {
    return null;
  }

  return createAnimationInstance({
    id: instanceId,
    targetId,
    animation,
    playback,
    animationPath,
  });
};

const ensureDialogueContentItems = (content, path) => {
  if (content === undefined) {
    return [];
  }

  if (
    !Array.isArray(content) ||
    content.some(
      (item) =>
        item === null || typeof item !== "object" || Array.isArray(item),
    )
  ) {
    throw new Error(`${path} must be an array of objects`);
  }

  return content;
};

const getDialogueContentTextLength = ({ content, path, variables, runtime }) =>
  ensureDialogueContentItems(content, path).reduce((length, item) => {
    const text = interpolateDialogueText(item.text, { variables, runtime });
    return length + `${text ?? ""}`.length;
  }, 0);

const getDuplicateItemIds = (items = []) => {
  const counts = new Map();

  for (const item of items) {
    if (!item?.id) {
      continue;
    }

    counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
  }

  return new Set(
    Array.from(counts.entries())
      .filter(([, count]) => count > 1)
      .map(([id]) => id),
  );
};

const getCharacterContainerId = (
  item,
  index = 0,
  duplicateCharacterIds = new Set(),
) => {
  if (!duplicateCharacterIds.has(item?.id)) {
    return `character-container-${item.id}`;
  }

  const spritePartIds =
    item?.sprites?.map(({ resourceId }) => resourceId) || [];

  if (spritePartIds.length === 0) {
    return `character-container-${item.id}`;
  }

  return `character-container-${item.id}-${index}-${spritePartIds.join("-")}`;
};

const getRequiredVisualTransform = (resources, item) => {
  if (item.transformId && item.transform) {
    throw new Error(
      `Visual item "${item.id}" cannot define both transformId and transform`,
    );
  }

  if (item.transform) {
    return item.transform;
  }

  if (!item.transformId) {
    throw new Error(
      `Visual item "${item.id}" requires transformId or transform`,
    );
  }

  const transform = getOwnProperty(resources.transforms, item.transformId);
  if (!transform) {
    throw new Error(
      `Transform "${item.transformId}" not found for visual item "${item.id}"`,
    );
  }

  return transform;
};

// A layout visual, inline or a layout resource, without a transform is
// centered on the screen at scale 1, like a background. A layout the size of
// the screen then covers it, so its elements keep their screen positions, and
// a scale or rotation turns it around the screen's center.
const getDefaultVisualLayoutTransform = (screen) => ({
  x: (screen?.width ?? 1920) / 2,
  y: (screen?.height ?? 1080) / 2,
  anchorX: 0.5,
  anchorY: 0.5,
  scaleX: 1,
  scaleY: 1,
  rotation: 0,
});

const getVisualLayoutTransform = (resources, item, screen) =>
  item.transformId || item.transform
    ? getRequiredVisualTransform(resources, item)
    : getDefaultVisualLayoutTransform(screen);

const getBackgroundTransform = (resources, background = {}) => {
  if (!background?.transformId) {
    return undefined;
  }

  const transform = getOwnProperty(
    resources.transforms,
    background.transformId,
  );
  if (!transform) {
    throw new Error(
      `Transform "${background.transformId}" not found for background`,
    );
  }

  return transform;
};

const BACKGROUND_TRANSFORM_FIELDS = [
  "x",
  "y",
  "anchorX",
  "anchorY",
  "scaleX",
  "scaleY",
  "flipX",
  "flipY",
  "rotation",
  "originX",
  "originY",
];

const hasBackgroundTransformOverrides = (background = {}) =>
  BACKGROUND_TRANSFORM_FIELDS.some((field) =>
    hasOwnProperty(background, field),
  );

const resolveBackgroundKind = (resources = {}, resourceId) => {
  if (!resourceId) {
    return undefined;
  }

  if (getOwnProperty(resources.images, resourceId)) {
    return "sprite";
  }

  if (getOwnProperty(resources.videos, resourceId)) {
    return "video";
  }

  if (getOwnProperty(resources.spritesheets, resourceId)) {
    return "spritesheet-animation";
  }

  if (getOwnProperty(resources.layouts, resourceId)) {
    return "container";
  }

  return undefined;
};

const resolveBackgroundTargetId = ({ resourceId, kind }) => {
  if (!resourceId) {
    return undefined;
  }

  if (kind) {
    return `bg-cg-background-${kind}`;
  }

  return `bg-cg-${resourceId}`;
};

const getTextStyleResources = (resources = {}) => resources.textStyles || {};
const getImageResources = (resources = {}) => resources.images || {};

const DEFAULT_SPRITESHEET_ANIMATION_SPEED = 0.5;

const resolveSpritesheetAnimationName = (
  spritesheet = {},
  animationName,
  resourceId,
) => {
  if (animationName) {
    if (!spritesheet.animations?.[animationName]) {
      throw new Error(
        `Animation '${animationName}' not found in spritesheet resource '${resourceId}'`,
      );
    }

    return animationName;
  }

  return Object.keys(spritesheet.animations ?? {})[0];
};

const SCALE_FIELDS = ["scaleX", "scaleY"];
const DEFAULT_SCALE = Object.freeze({ scaleX: 1, scaleY: 1 });

// The scaleX and scaleY a resource sets, each 1 when it is left out. `label`
// names the resource in the error for a value that cannot be a scale.
const readResourceScale = (resource, label) => {
  const scale = { ...DEFAULT_SCALE };
  for (const field of SCALE_FIELDS) {
    const value = resource[field];
    if (value === undefined) {
      continue;
    }

    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(
        `${label} ${field} must be a finite number greater than 0`,
      );
    }

    scale[field] = value;
  }

  return scale;
};

// A scale of 1 leaves the size as authored, and a missing size stays missing,
// for the renderer to report. Sizes are not rounded: the renderer rounds once,
// after the transform scale.
const scaleSize = (size, scale) =>
  scale === 1 || size === undefined ? size : size * scale;

// An image, video or spritesheet resource's scaleX and scaleY resize it from
// the size it was uploaded at, wherever it is drawn at that size: as a
// background, as a visual, as a character's sprite layer, and as a layout
// sprite without a width or height of its own. They apply before the
// transform, like a character's scale. `scale` is a further scale, such as
// the character's for a sprite layer.
const getMediaResourceSize = (
  resource,
  kind,
  resourceId,
  scale = DEFAULT_SCALE,
) => {
  const resourceScale = readResourceScale(resource, `${kind} "${resourceId}"`);

  return {
    width: scaleSize(resource.width, resourceScale.scaleX * scale.scaleX),
    height: scaleSize(resource.height, resourceScale.scaleY * scale.scaleY),
  };
};

// `width` and `height` are a size the item sets itself, which replaces the
// spritesheet's scaled size. `scale` is a further scale for the spritesheet's
// own size, such as a character's.
const createAnimatedSpriteElement = ({
  id,
  resourceId,
  spritesheet,
  animationName,
  animationSpeed,
  loop,
  width,
  height,
  scale = DEFAULT_SCALE,
  transform = {},
} = {}) => {
  const resolvedAnimationName = resolveSpritesheetAnimationName(
    spritesheet,
    animationName,
    resourceId,
  );
  const animationDef = resolvedAnimationName
    ? spritesheet.animations?.[resolvedAnimationName]
    : undefined;

  if (!animationDef) {
    console.warn(`Spritesheet animation not found: ${resourceId}`);
    return undefined;
  }

  const size =
    width === undefined || height === undefined
      ? getMediaResourceSize(spritesheet, "Spritesheet", resourceId, scale)
      : {};

  return {
    id,
    type: "spritesheet-animation",
    ...transform,
    width: width ?? size.width,
    height: height ?? size.height,
    src: spritesheet.fileId,
    atlas: spritesheet.jsonData,
    playback: {
      frames: animationDef.frames,
      animationSpeed:
        animationSpeed ??
        animationDef.animationSpeed ??
        DEFAULT_SPRITESHEET_ANIMATION_SPEED,
      loop: loop ?? animationDef.loop ?? true,
    },
  };
};

// A character resource's scaleX and scaleY resize the character's sprite
// layers, so they apply before the transform the character is shown with. The
// container keeps the transform's own scale, anchor and origin: one shared
// transform then places characters drawn at different sizes alike, and a scale
// override or a scale tween on the container multiplies with the character
// scale instead of replacing it. A sprite layer's own resource scale
// multiplies with it.
const getCharacterScale = (resources = {}, characterId) => {
  if (typeof characterId !== "string" || characterId.length === 0) {
    return DEFAULT_SCALE;
  }

  const character = getOwnProperty(resources.characters, characterId);
  if (!character) {
    return DEFAULT_SCALE;
  }

  return readResourceScale(character, `Character "${characterId}"`);
};

const createCharacterSpriteLayerElement = ({
  id,
  item,
  resources = {},
  scale = DEFAULT_SCALE,
} = {}) => {
  const imageResource = getOwnProperty(resources.images, item.resourceId);
  if (imageResource) {
    return {
      type: "sprite",
      id,
      src: imageResource.fileId,
      ...getMediaResourceSize(imageResource, "Image", item.resourceId, scale),
      x: 0,
      y: 0,
    };
  }

  const spritesheet = getOwnProperty(resources.spritesheets, item.resourceId);
  if (spritesheet) {
    return createAnimatedSpriteElement({
      id,
      resourceId: item.resourceId,
      spritesheet,
      animationName: item.animationName,
      animationSpeed: item.animationSpeed,
      loop: item.loop,
      scale,
      transform: {
        x: 0,
        y: 0,
      },
    });
  }

  console.warn(`Character sprite resource not found: ${item.resourceId}`);
  return undefined;
};
const getColorResources = (resources = {}) => resources.colors || {};
const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const getLayoutResourcePath = (path, key) =>
  path === "root" ? `${key}` : `${path}.${key}`;

const ensureNonEmptyLayoutResourceId = (value, path, fieldName) => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `${fieldName} at "${path}" must resolve to a non-empty string`,
    );
  }
};

const ensureNormalizedAlpha = (value, fieldName, textStyleId) => {
  if (value === undefined) {
    return 1;
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `${fieldName} for text style "${textStyleId}" must be a number between 0 and 1`,
    );
  }

  if (value < 0 || value > 1) {
    throw new Error(
      `${fieldName} for text style "${textStyleId}" must be a number between 0 and 1`,
    );
  }

  return value;
};

const ensureFiniteShadowNumber = (
  value,
  fieldName,
  textStyleId,
  defaultValue,
  { minimum } = {},
) => {
  if (value === undefined) {
    return defaultValue;
  }

  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (minimum !== undefined && value < minimum)
  ) {
    const minimumMessage =
      minimum === undefined
        ? "a finite number"
        : `a finite number >= ${minimum}`;
    throw new Error(
      `shadow.${fieldName} for text style "${textStyleId}" must be ${minimumMessage}`,
    );
  }

  return value;
};

const normalizeHexColor = (value, errorContext) => {
  if (typeof value !== "string" || !HEX_COLOR_PATTERN.test(value)) {
    throw new Error(`${errorContext} must resolve to a hex color`);
  }

  if (value.length === 4) {
    return `#${value
      .slice(1)
      .split("")
      .map((character) => character.repeat(2))
      .join("")}`;
  }

  return value;
};

const applyAlphaToHexColor = (value, alpha, errorContext) => {
  const normalizedHexColor = normalizeHexColor(value, errorContext);

  if (alpha === 1) {
    return normalizedHexColor;
  }

  const red = Number.parseInt(normalizedHexColor.slice(1, 3), 16);
  const green = Number.parseInt(normalizedHexColor.slice(3, 5), 16);
  const blue = Number.parseInt(normalizedHexColor.slice(5, 7), 16);

  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
};

const resolveTextStyleResource = (resources = {}, textStyleId) => {
  const textStyleResource = getOwnProperty(
    getTextStyleResources(resources),
    textStyleId,
  );

  if (!textStyleResource) {
    throw new Error(`Text style "${textStyleId}" not found`);
  }

  const fontIds = Array.isArray(textStyleResource.fontId)
    ? textStyleResource.fontId
    : [textStyleResource.fontId];
  const fontFamilies = fontIds.map((fontId) => {
    const fontResource = getOwnProperty(resources.fonts, fontId);
    if (!fontResource) {
      throw new Error(
        `Font "${fontId}" not found for text style "${textStyleId}"`,
      );
    }

    return fontResource.fileId;
  });

  const colorResource = getOwnProperty(
    resources.colors,
    textStyleResource.colorId,
  );
  if (!colorResource) {
    throw new Error(
      `Color "${textStyleResource.colorId}" not found for text style "${textStyleId}"`,
    );
  }

  const colorAlpha = ensureNormalizedAlpha(
    textStyleResource.colorAlpha,
    "colorAlpha",
    textStyleId,
  );

  const resolvedTextStyle = {
    // Pixi mutates array-valued fontFamily while parsing it, but Immer freezes
    // the render state. A string makes Pixi parse into its own mutable array.
    fontFamily: Array.isArray(textStyleResource.fontId)
      ? fontFamilies.join(", ")
      : fontFamilies[0],
    fontSize: textStyleResource.fontSize ?? 16,
    fontWeight: textStyleResource.fontWeight ?? "400",
    fontStyle: textStyleResource.fontStyle ?? "normal",
    lineHeight: textStyleResource.lineHeight ?? 1.2,
    fill: applyAlphaToHexColor(
      colorResource.hex,
      colorAlpha,
      `Color "${textStyleResource.colorId}" for text style "${textStyleId}"`,
    ),
  };

  if (textStyleResource.align !== undefined) {
    resolvedTextStyle.align = textStyleResource.align;
  }

  if (textStyleResource.wordWrap !== undefined) {
    resolvedTextStyle.wordWrap = textStyleResource.wordWrap;
  }

  if (textStyleResource.breakWords !== undefined) {
    resolvedTextStyle.breakWords = textStyleResource.breakWords;
  }

  if (textStyleResource.wordWrapWidth !== undefined) {
    resolvedTextStyle.wordWrapWidth = textStyleResource.wordWrapWidth;
  }

  if (textStyleResource.strokeColorId) {
    const strokeColorResource = getOwnProperty(
      resources.colors,
      textStyleResource.strokeColorId,
    );

    if (!strokeColorResource) {
      throw new Error(
        `Stroke color "${textStyleResource.strokeColorId}" not found for text style "${textStyleId}"`,
      );
    }

    const strokeAlpha = ensureNormalizedAlpha(
      textStyleResource.strokeAlpha,
      "strokeAlpha",
      textStyleId,
    );

    resolvedTextStyle.strokeColor = applyAlphaToHexColor(
      strokeColorResource.hex,
      strokeAlpha,
      `Stroke color "${textStyleResource.strokeColorId}" for text style "${textStyleId}"`,
    );
  } else if (textStyleResource.strokeAlpha !== undefined) {
    throw new Error(
      `strokeAlpha for text style "${textStyleId}" requires strokeColorId`,
    );
  }

  if (textStyleResource.strokeWidth !== undefined) {
    resolvedTextStyle.strokeWidth = textStyleResource.strokeWidth;
  }

  if (textStyleResource.shadow !== undefined) {
    const shadowColorResource = getOwnProperty(
      resources.colors,
      textStyleResource.shadow.colorId,
    );

    if (!shadowColorResource) {
      throw new Error(
        `Shadow color "${textStyleResource.shadow.colorId}" not found for text style "${textStyleId}"`,
      );
    }

    resolvedTextStyle.shadow = {
      color: normalizeHexColor(
        shadowColorResource.hex,
        `Shadow color "${textStyleResource.shadow.colorId}" for text style "${textStyleId}"`,
      ),
      alpha: ensureNormalizedAlpha(
        textStyleResource.shadow.alpha,
        "shadow.alpha",
        textStyleId,
      ),
      blur: ensureFiniteShadowNumber(
        textStyleResource.shadow.blur,
        "blur",
        textStyleId,
        0,
        { minimum: 0 },
      ),
      offsetX: ensureFiniteShadowNumber(
        textStyleResource.shadow.offsetX,
        "offsetX",
        textStyleId,
        2,
      ),
      offsetY: ensureFiniteShadowNumber(
        textStyleResource.shadow.offsetY,
        "offsetY",
        textStyleId,
        2,
      ),
    };
  }

  return resolvedTextStyle;
};

const cloneLayoutValue = (value) => {
  if (Array.isArray(value)) {
    return value.map(cloneLayoutValue);
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, nestedValue]) => [
      key,
      cloneLayoutValue(nestedValue),
    ]),
  );
};

// Layouts may contain arbitrary JSON metadata/action keys. Assignment to
// target["__proto__"] would invoke Object.prototype's setter, silently losing
// data and making later resolution passes observe inherited element fields.
// Define an ordinary own property, retaining plain-object output and key order.
const setLayoutOwnProperty = (target, key, value) => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
};

// Layout elements may not author inline textStyle; they reference
// resources.textStyles through textStyleId. A run inside the content array of a
// text element is the writer's text rather than layout design, so it may carry
// a narrow emphasis override. The renderer merges a run's textStyle over the
// element's own style, so the override only needs the fields it changes.
const TEXT_RUN_ELEMENT_TYPES = new Set(["text", "text-revealing"]);
const TEXT_RUN_STYLE_FIELDS = [
  "fontWeight",
  "fontStyle",
  "textDecoration",
  "fill",
];
const TEXT_RUN_FONT_WEIGHT_KEYWORDS = new Set([
  "normal",
  "bold",
  "bolder",
  "lighter",
]);
const TEXT_RUN_FONT_STYLES = new Set(["normal", "italic", "oblique"]);
const TEXT_RUN_TEXT_DECORATIONS = new Set(["none", "underline"]);
const NUMERIC_FONT_WEIGHT_PATTERN = /^\d+(?:\.\d+)?$/;

const isTextRunFontWeight = (value) => {
  if (typeof value === "string" && TEXT_RUN_FONT_WEIGHT_KEYWORDS.has(value)) {
    return true;
  }

  const weight =
    typeof value === "string" && NUMERIC_FONT_WEIGHT_PATTERN.test(value)
      ? Number(value)
      : value;

  return (
    typeof weight === "number" &&
    Number.isFinite(weight) &&
    weight >= 1 &&
    weight <= 1000
  );
};

const resolveTextRunStyle = (textStyle, path) => {
  if (!textStyle || typeof textStyle !== "object" || Array.isArray(textStyle)) {
    throw new Error(`Inline textStyle at "${path}" must be an object`);
  }

  const resolvedTextStyle = {};

  for (const [field, value] of Object.entries(textStyle)) {
    if (!TEXT_RUN_STYLE_FIELDS.includes(field)) {
      throw new Error(
        `Inline textStyle.${field} is not allowed in text content runs at "${path}". Only fontWeight, fontStyle, textDecoration, and fill may be authored inline; use textStyleId for other style changes`,
      );
    }

    if (field === "fontWeight" && !isTextRunFontWeight(value)) {
      throw new Error(
        `Inline textStyle.fontWeight at "${path}" must be normal, bold, bolder, lighter, or a number from 1 to 1000`,
      );
    }

    if (field === "fontStyle" && !TEXT_RUN_FONT_STYLES.has(value)) {
      throw new Error(
        `Inline textStyle.fontStyle at "${path}" must be normal, italic, or oblique`,
      );
    }

    if (field === "textDecoration" && !TEXT_RUN_TEXT_DECORATIONS.has(value)) {
      throw new Error(
        `Inline textStyle.textDecoration at "${path}" must be none or underline`,
      );
    }

    resolvedTextStyle[field] =
      field === "fill"
        ? normalizeHexColor(value, `Inline textStyle.fill at "${path}"`)
        : value;
  }

  return resolvedTextStyle;
};

// A run's textStyleId resolves first; its inline textStyle fields then replace
// the matching fields of the resolved style. Furigana and any other nested
// object keep the strict layout rules.
const resolveTextRun = (run, resources, path) => {
  const resolvedRun = {};

  for (const [key, value] of Object.entries(run)) {
    if (key === "textStyle" || key === "textStyleId") {
      continue;
    }

    setLayoutOwnProperty(
      resolvedRun,
      key,
      resolveTextStyleIds(value, resources, getLayoutResourcePath(path, key)),
    );
  }

  let textStyle;

  if (run.textStyleId !== undefined) {
    ensureNonEmptyLayoutResourceId(run.textStyleId, path, "textStyleId");
    textStyle = resolveTextStyleResource(resources, run.textStyleId);
  }

  if (run.textStyle !== undefined) {
    textStyle = { ...textStyle, ...resolveTextRunStyle(run.textStyle, path) };
  }

  if (textStyle !== undefined) {
    resolvedRun.textStyle = textStyle;
  }

  return resolvedRun;
};

export const resolveTextStyleIds = (node, resources = {}, path = "root") => {
  if (Array.isArray(node)) {
    return node.map((item, index) =>
      resolveTextStyleIds(item, resources, `${path}[${index}]`),
    );
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  if (Object.prototype.hasOwnProperty.call(node, "textStyle")) {
    throw new Error(
      `Inline textStyle is not allowed in layout elements at "${path}". Use textStyleId instead`,
    );
  }

  const resolvedNode = {};

  for (const [key, value] of Object.entries(node)) {
    if (key === "filters") {
      resolvedNode[key] = cloneLayoutValue(value);
      continue;
    }

    if (key === "textStyleId") {
      continue;
    }

    if (
      key === "content" &&
      Array.isArray(value) &&
      TEXT_RUN_ELEMENT_TYPES.has(node.type)
    ) {
      const contentPath = getLayoutResourcePath(path, key);

      setLayoutOwnProperty(
        resolvedNode,
        key,
        value.map((item, index) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? resolveTextRun(item, resources, `${contentPath}[${index}]`)
            : resolveTextStyleIds(item, resources, `${contentPath}[${index}]`),
        ),
      );
      continue;
    }

    setLayoutOwnProperty(
      resolvedNode,
      key,
      resolveTextStyleIds(value, resources, getLayoutResourcePath(path, key)),
    );
  }

  if (node.textStyleId !== undefined) {
    ensureNonEmptyLayoutResourceId(node.textStyleId, path, "textStyleId");

    resolvedNode.textStyle = resolveTextStyleResource(
      resources,
      node.textStyleId,
    );
  }

  return resolvedNode;
};

const resolveColorResource = (resources = {}, colorId) => {
  const colorResource = getOwnProperty(getColorResources(resources), colorId);

  if (!colorResource) {
    throw new Error(`Color "${colorId}" not found`);
  }

  return normalizeHexColor(colorResource.hex, `Color "${colorId}"`);
};

const getRectColorFieldReplacement = (fieldName) => {
  if (fieldName === "hover.fill") {
    return "hover.colorId";
  }

  if (fieldName === "click.fill") {
    return "click.colorId";
  }

  if (fieldName === "rightClick.fill") {
    return "rightClick.colorId";
  }

  return "colorId";
};

const ensureNoInlineRectInteractionFill = (node, interactionKey, path) => {
  const interaction = node?.[interactionKey];

  if (
    !interaction ||
    typeof interaction !== "object" ||
    Array.isArray(interaction)
  ) {
    return;
  }

  if (Object.prototype.hasOwnProperty.call(interaction, "fill")) {
    throw new Error(
      `Inline ${interactionKey}.fill is not allowed in rect layout elements at "${path}". Use ${getRectColorFieldReplacement(`${interactionKey}.fill`)} instead`,
    );
  }
};

const resolveRectInteractionColorIds = (
  node,
  resources = {},
  path = "root",
) => {
  if (Array.isArray(node)) {
    return node.map((item, index) =>
      resolveColorIds(item, resources, `${path}[${index}]`),
    );
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const resolvedNode = {};

  for (const [key, value] of Object.entries(node)) {
    if (key === "colorId") {
      continue;
    }

    setLayoutOwnProperty(
      resolvedNode,
      key,
      resolveColorIds(value, resources, getLayoutResourcePath(path, key)),
    );
  }

  if (node.colorId !== undefined) {
    ensureNonEmptyLayoutResourceId(node.colorId, path, "colorId");
    resolvedNode.fill = resolveColorResource(resources, node.colorId);
  }

  return resolvedNode;
};

export const resolveColorIds = (node, resources = {}, path = "root") => {
  if (Array.isArray(node)) {
    return node.map((item, index) =>
      resolveColorIds(item, resources, `${path}[${index}]`),
    );
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  if (node.type === "rect") {
    if (Object.prototype.hasOwnProperty.call(node, "fill")) {
      throw new Error(
        `Inline fill is not allowed in rect layout elements at "${path}". Use ${getRectColorFieldReplacement("fill")} instead`,
      );
    }

    ensureNoInlineRectInteractionFill(node, "hover", path);
    ensureNoInlineRectInteractionFill(node, "click", path);
    ensureNoInlineRectInteractionFill(node, "rightClick", path);
  }

  const resolvedNode = {};

  for (const [key, value] of Object.entries(node)) {
    if (key === "filters") {
      resolvedNode[key] = cloneLayoutValue(value);
      continue;
    }

    if (node.type === "rect" && key === "colorId") {
      continue;
    }

    if (
      node.type === "rect" &&
      (key === "hover" || key === "click" || key === "rightClick")
    ) {
      resolvedNode[key] = resolveRectInteractionColorIds(
        value,
        resources,
        getLayoutResourcePath(path, key),
      );
      continue;
    }

    setLayoutOwnProperty(
      resolvedNode,
      key,
      resolveColorIds(value, resources, getLayoutResourcePath(path, key)),
    );
  }

  if (node.type === "rect" && node.colorId !== undefined) {
    ensureNonEmptyLayoutResourceId(node.colorId, path, "colorId");
    resolvedNode.fill = resolveColorResource(resources, node.colorId);
  }

  return resolvedNode;
};

const resolveImageResource = (resources = {}, imageId) => {
  const imageResource = getOwnProperty(getImageResources(resources), imageId);

  if (!imageResource) {
    return null;
  }

  return imageResource;
};

const getSpriteFieldReplacement = (fieldName) => {
  if (
    fieldName === "hoverUrl" ||
    fieldName === "hoverSrc" ||
    fieldName === "hover.src"
  ) {
    return "hoverImageId";
  }

  if (
    fieldName === "clickUrl" ||
    fieldName === "clickSrc" ||
    fieldName === "click.src"
  ) {
    return "clickImageId";
  }

  return "imageId";
};

const ensureNoInlineSpriteInteractionSource = (
  node,
  interactionKey,
  path,
  fieldName,
) => {
  const interaction = node?.[interactionKey];

  if (
    !interaction ||
    typeof interaction !== "object" ||
    Array.isArray(interaction)
  ) {
    return;
  }

  if (Object.prototype.hasOwnProperty.call(interaction, fieldName)) {
    throw new Error(
      `Inline ${interactionKey}.${fieldName} is not allowed in sprite layout elements at "${path}". Use ${getSpriteFieldReplacement(`${interactionKey}.${fieldName}`)} instead`,
    );
  }
};

const setResolvedSpriteInteractionSource = (
  resolvedNode,
  interactionKey,
  source,
) => {
  const interaction = resolvedNode[interactionKey];

  resolvedNode[interactionKey] = {
    ...(interaction &&
    typeof interaction === "object" &&
    !Array.isArray(interaction)
      ? interaction
      : {}),
    src: source,
  };
};

export const resolveImageIds = (node, resources = {}, path = "root") => {
  if (Array.isArray(node)) {
    return node.map((item, index) =>
      resolveImageIds(item, resources, `${path}[${index}]`),
    );
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  if (node.type === "sprite") {
    for (const fieldName of [
      "url",
      "src",
      "hoverUrl",
      "hoverSrc",
      "clickUrl",
      "clickSrc",
    ]) {
      if (Object.prototype.hasOwnProperty.call(node, fieldName)) {
        throw new Error(
          `Inline ${fieldName} is not allowed in sprite layout elements at "${path}". Use ${getSpriteFieldReplacement(fieldName)} instead`,
        );
      }
    }

    ensureNoInlineSpriteInteractionSource(node, "hover", path, "src");
    ensureNoInlineSpriteInteractionSource(node, "click", path, "src");
  }

  const resolvedNode = {};

  for (const [key, value] of Object.entries(node)) {
    if (key === "filters") {
      resolvedNode[key] = cloneLayoutValue(value);
      continue;
    }

    if (
      node.type === "sprite" &&
      (key === "imageId" || key === "hoverImageId" || key === "clickImageId")
    ) {
      continue;
    }

    setLayoutOwnProperty(
      resolvedNode,
      key,
      resolveImageIds(value, resources, getLayoutResourcePath(path, key)),
    );
  }

  if (node.type === "sprite" && node.imageId !== undefined) {
    ensureNonEmptyLayoutResourceId(node.imageId, path, "imageId");
    const imageResource = resolveImageResource(resources, node.imageId);
    const imageSource = imageResource?.fileId ?? node.imageId;

    resolvedNode.src = imageSource;

    // A sprite without a size of its own takes its image's scaled size.
    if (
      imageResource &&
      (resolvedNode.width === undefined || resolvedNode.height === undefined)
    ) {
      const imageSize = getMediaResourceSize(
        imageResource,
        "Image",
        node.imageId,
      );

      if (resolvedNode.width === undefined && imageSize.width !== undefined) {
        resolvedNode.width = imageSize.width;
      }

      if (resolvedNode.height === undefined && imageSize.height !== undefined) {
        resolvedNode.height = imageSize.height;
      }
    }
  }

  if (node.type === "sprite" && node.hoverImageId !== undefined) {
    ensureNonEmptyLayoutResourceId(node.hoverImageId, path, "hoverImageId");
    setResolvedSpriteInteractionSource(
      resolvedNode,
      "hover",
      resolveImageResource(resources, node.hoverImageId)?.fileId ??
        node.hoverImageId,
    );
  }

  if (node.type === "sprite" && node.clickImageId !== undefined) {
    ensureNonEmptyLayoutResourceId(node.clickImageId, path, "clickImageId");
    setResolvedSpriteInteractionSource(
      resolvedNode,
      "click",
      resolveImageResource(resources, node.clickImageId)?.fileId ??
        node.clickImageId,
    );
  }

  return resolvedNode;
};

// Layout elements are RouteGraphics-facing, where `alpha` is canonical. Old
// Route Engine projects were documented with `opacity`, so normalize only
// element objects (not nested interaction metadata) and prefer an explicitly
// authored alpha when both names are present.
const isLayoutTemplateBranchField = (key) =>
  key === "$else" || key.startsWith("$if ") || key.startsWith("$for ");

const resolveLayoutAlphaAliases = (node, { isElementPatch = false } = {}) => {
  if (Array.isArray(node)) {
    return node.map((value) =>
      resolveLayoutAlphaAliases(value, { isElementPatch }),
    );
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const resolvedNode = cloneLayoutValue(node);
  const isElement = typeof node.type === "string";

  if ((isElement || isElementPatch) && hasOwnProperty(node, "opacity")) {
    if (!hasOwnProperty(node, "alpha")) {
      resolvedNode.alpha = node.opacity;
    }
    delete resolvedNode.opacity;
  }

  for (const fieldName of ["elements", "children"]) {
    if (hasOwnProperty(node, fieldName)) {
      resolvedNode[fieldName] = resolveLayoutAlphaAliases(node[fieldName]);
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (isLayoutTemplateBranchField(key)) {
      resolvedNode[key] = resolveLayoutAlphaAliases(value, {
        isElementPatch: isElement || isElementPatch,
      });
    }
  }

  return resolvedNode;
};

export const resolveLayoutReferences = (node, resources = {}, path = "root") =>
  resolveLayoutAlphaAliases(
    resolveImageIds(
      resolveColorIds(
        resolveTextStyleIds(node, resources, path),
        resources,
        path,
      ),
      resources,
      path,
    ),
  );

export const resolveLayoutResourceIds = resolveLayoutReferences;

const getStoryContainer = (elements = []) => {
  return elements.find((element) => element.id === "story");
};

const collectRenderElementIds = (elements, ids = new Set()) => {
  if (!Array.isArray(elements)) {
    return ids;
  }

  for (const element of elements) {
    if (typeof element?.id === "string") {
      ids.add(element.id);
    }
    collectRenderElementIds(element?.children, ids);
  }
  return ids;
};

// Stable layout occurrence ids: every authored layout element id is rendered
// under the namespace of its owning semantic slot (background, layout action,
// overlay stack entry, visual item, dialogue UI, ...). The namespace is the
// owner's own stable root id, never a traversal counter or duplicate-ordering
// heuristic, so an instance's ids depend only on its own slot identity.
// Adding, removing, or re-rendering unrelated layouts, overlays, or
// conditionals therefore never rekeys another instance's element ids, and
// native inputs keyed by those ids keep their DOM identity, typed text, and
// focus. Authored ids duplicated within one instance get a deterministic
// "-1", "-2", ... suffix. Root container ids themselves are never renamed.
// The @layout/ prefix separates descendants from engine roots. Segment
// encoding reserves "--" for the namespace separator, so authored ids and
// slot keys cannot impersonate another slot/id pair. Ordinary hyphenated ids
// stay readable.
const encodeLayoutIdSegment = (value) =>
  encodeURIComponent(value).replaceAll("--", "%2D%2D");

const claimLayoutInstanceNamespace = (layoutInstanceState, slotKey) => {
  const baseKey = encodeLayoutIdSegment(
    typeof slotKey === "string" && slotKey.length > 0 ? slotKey : "layout",
  );
  let namespace = baseKey;
  let suffix = 2;
  while (layoutInstanceState.claimedNamespaces.has(namespace)) {
    namespace = `${baseKey}-${suffix++}`;
  }
  layoutInstanceState.claimedNamespaces.add(namespace);
  return namespace;
};

const registerLayoutInstanceElements = ({
  state,
  elements,
  layoutInstanceState,
  rootId,
}) => {
  if (!layoutInstanceState || !Array.isArray(elements)) {
    return elements;
  }

  const namespace = claimLayoutInstanceNamespace(layoutInstanceState, rootId);
  const occupiedIds = collectRenderElementIds(state.elements);
  if (typeof rootId === "string") {
    occupiedIds.add(rootId);
  }

  // Whole-object template bindings may reuse frozen variable values, including
  // the same object in several positions. Clone each occurrence separately.
  const visit = (items) => {
    if (!Array.isArray(items)) return items;
    return items.map((element) => {
      if (!element || typeof element !== "object" || Array.isArray(element)) {
        return element;
      }
      const renderedElement = { ...element };
      if (typeof element.id === "string") {
        const baseId = `@layout/${namespace}--${encodeLayoutIdSegment(element.id)}`;
        let uniqueId = baseId;
        let suffix = 1;
        while (
          layoutInstanceState.usedIds.has(uniqueId) ||
          occupiedIds.has(uniqueId)
        ) {
          uniqueId = `${baseId}-${suffix++}`;
        }
        renderedElement.id = uniqueId;
        layoutInstanceState.usedIds.add(uniqueId);
      }
      if (Array.isArray(element.children)) {
        renderedElement.children = visit(element.children);
      }
      return renderedElement;
    });
  };

  return visit(elements);
};

const DEFAULT_BACKGROUND_COLOR = "#000000";
const BACKGROUND_COLOR_ELEMENT_ID = "bg-cg-background-color";

const resolveBackgroundFill = ({ resources = {}, background = {}, screen }) => {
  if (background?.colorId === undefined) {
    return normalizeHexColor(
      screen?.backgroundColor ?? DEFAULT_BACKGROUND_COLOR,
      "screen.backgroundColor",
    );
  }

  return resolveColorResource(resources, background.colorId);
};

const getBackgroundAlpha = (background = {}) => getAuthoredAlpha(background);

const getBackgroundBlur = (background = {}) => {
  if (
    !background.blur ||
    typeof background.blur !== "object" ||
    Array.isArray(background.blur)
  ) {
    return undefined;
  }

  return background.blur;
};

const getShaderFilters = (value = {}) =>
  Array.isArray(value.filters) ? value.filters : undefined;

const getBackgroundAppearance = (
  background = {},
  { includeDefaultAlpha = false } = {},
) => {
  const alpha = getBackgroundAlpha(background);
  const blur = getBackgroundBlur(background);
  const filters = getShaderFilters(background);
  const appearance = {};

  if (includeDefaultAlpha || alpha !== undefined) {
    appearance.alpha = alpha ?? 1;
  }

  if (blur) {
    appearance.blur = blur;
  }

  if (filters) {
    appearance.filters = filters;
  }

  return appearance;
};

const getScreenAlpha = (screenState = {}) => getAuthoredAlpha(screenState);

const getScreenBlur = (screenState = {}) => {
  if (
    !screenState.blur ||
    typeof screenState.blur !== "object" ||
    Array.isArray(screenState.blur)
  ) {
    return undefined;
  }

  return screenState.blur;
};

const getScreenAppearance = (screenState = {}) => {
  const alpha = getScreenAlpha(screenState);
  const blur = getScreenBlur(screenState);
  const appearance = {};

  if (alpha !== undefined) {
    appearance.alpha = alpha;
  }

  if (blur) {
    appearance.blur = blur;
  }

  return appearance;
};

const getItemAppearance = (item = {}) => {
  const appearance = getScreenAppearance(item);
  const filters = getShaderFilters(item);

  if (filters) {
    appearance.filters = filters;
  }

  return appearance;
};

const resolveElementScale = (transform, item, scaleField, flipField) => {
  const scale = item[scaleField] ?? transform[scaleField];
  const shouldFlip = item[flipField] ?? transform[flipField] ?? false;

  return shouldFlip ? (scale ?? 1) * -1 : scale;
};

const getElementTransform = (transform = {}, item = {}) => {
  const elementTransform = {
    x: item.x ?? transform.x,
    y: item.y ?? transform.y,
    anchorX: item.anchorX ?? transform.anchorX,
    anchorY: item.anchorY ?? transform.anchorY,
    rotation: item.rotation ?? transform.rotation,
    scaleX: resolveElementScale(transform, item, "scaleX", "flipX"),
    scaleY: resolveElementScale(transform, item, "scaleY", "flipY"),
  };

  const originX = item.originX ?? transform.originX;
  const originY = item.originY ?? transform.originY;

  if (originX !== undefined) {
    elementTransform.originX = originX;
  }

  if (originY !== undefined) {
    elementTransform.originY = originY;
  }

  return elementTransform;
};

const VISUAL_TEXT_RESERVED_FIELDS = [
  "id",
  "type",
  "resourceId",
  "layout",
  "transformId",
  "transform",
  "x",
  "y",
  "anchorX",
  "anchorY",
  "scaleX",
  "scaleY",
  "flipX",
  "flipY",
  "rotation",
  "originX",
  "originY",
  "layer",
  "alpha",
  "opacity",
  "blur",
  "filters",
  "animations",
];

const hasCompleteVisualText = (item = {}) =>
  item.text &&
  hasOwnProperty(item.text, "content") &&
  hasOwnProperty(item.text, "textStyleId");

const hasCompleteVisualLayout = (item = {}) =>
  item.layout && Array.isArray(item.layout.elements);

const getVisualSubjectKey = (item = {}) => {
  if (item.resourceId) {
    return item.resourceId;
  }

  if (hasCompleteVisualText(item)) {
    return "text";
  }

  if (hasCompleteVisualLayout(item)) {
    return "inline-layout";
  }

  return undefined;
};

const resolveParticleTextureReference = (texture, resources = {}) => {
  if (typeof texture === "string") {
    return getOwnProperty(resources.images, texture)?.fileId ?? texture;
  }

  if (!texture || typeof texture !== "object" || Array.isArray(texture)) {
    return texture;
  }

  if (texture.imageId) {
    return (
      getOwnProperty(resources.images, texture.imageId)?.fileId ??
      texture.imageId
    );
  }

  if (!Array.isArray(texture.items)) {
    return texture;
  }

  return {
    ...texture,
    items: texture.items.map((item) => {
      if (typeof item === "string") {
        return getOwnProperty(resources.images, item)?.fileId ?? item;
      }

      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return item;
      }

      if (item.imageId) {
        const { imageId, ...rest } = item;
        return {
          ...rest,
          src: getOwnProperty(resources.images, imageId)?.fileId ?? imageId,
        };
      }

      if (typeof item.src === "string") {
        return {
          ...item,
          src: getOwnProperty(resources.images, item.src)?.fileId ?? item.src,
        };
      }

      return item;
    }),
  };
};

const createParticleVisualElement = ({ item, particle, resources }) => {
  const transform = getRequiredVisualTransform(resources, item);
  const particleElement = structuredClone(particle);
  const appearanceTexture = particleElement.modules?.appearance?.texture;

  if (appearanceTexture !== undefined) {
    particleElement.modules.appearance.texture =
      resolveParticleTextureReference(appearanceTexture, resources);
  }

  if (particleElement.texture !== undefined) {
    particleElement.texture = resolveParticleTextureReference(
      particleElement.texture,
      resources,
    );
  }

  const visualContainer = {
    id: `visual-${item.id}`,
    type: "container",
    children: [
      {
        ...particleElement,
        id: `visual-${item.id}-particles`,
        type: "particles",
        x: 0,
        y: 0,
      },
    ],
    ...getElementTransform(transform, item),
  };
  Object.assign(visualContainer, getItemAppearance(item));
  return visualContainer;
};

const assertVisualItemConfig = (item) => {
  const subjectCount = [item.resourceId, item.text, item.layout].filter(
    (subject) => subject !== undefined,
  ).length;

  if (subjectCount > 1) {
    if (
      subjectCount === 2 &&
      item.resourceId !== undefined &&
      item.text !== undefined
    ) {
      throw new Error(
        `Visual item "${item.id}" cannot define both resourceId and text`,
      );
    }

    throw new Error(
      `Visual item "${item.id}" must define only one of resourceId, text, or layout`,
    );
  }

  if (item.transformId && item.transform) {
    throw new Error(
      `Visual item "${item.id}" cannot define both transformId and transform`,
    );
  }

  if (item.text && !hasCompleteVisualText(item)) {
    throw new Error(
      `Visual item "${item.id}" text requires content and textStyleId`,
    );
  }

  if (item.layout && !hasCompleteVisualLayout(item)) {
    throw new Error(`Visual item "${item.id}" layout requires elements`);
  }

  if (item.text) {
    for (const fieldName of VISUAL_TEXT_RESERVED_FIELDS) {
      if (hasOwnProperty(item.text, fieldName)) {
        throw new Error(
          `Visual item "${item.id}" text.${fieldName} is reserved for the visual item`,
        );
      }
    }
  }
};

const createBackgroundColorElement = ({
  resources,
  background,
  screen = { width: 1920, height: 1080 },
  includeAlpha = false,
}) => {
  const element = {
    id: BACKGROUND_COLOR_ELEMENT_ID,
    type: "rect",
    x: 0,
    y: 0,
    width: screen?.width ?? 1920,
    height: screen?.height ?? 1080,
    fill: resolveBackgroundFill({ resources, background, screen }),
  };

  if (includeAlpha) {
    const alpha = getBackgroundAlpha(background);
    if (alpha !== undefined) {
      element.alpha = alpha;
    }

    const filters = getShaderFilters(background);
    if (filters) {
      element.filters = filters;
    }
  }

  return element;
};

const hasRenderableBackgroundResource = (resources = {}, resourceId) => {
  if (!resourceId) {
    return false;
  }

  return !!(
    getOwnProperty(resources.images, resourceId) ||
    getOwnProperty(resources.videos, resourceId) ||
    getOwnProperty(resources.spritesheets, resourceId) ||
    getOwnProperty(resources.layouts, resourceId)
  );
};

const resolveBackgroundAnimationTarget = ({
  resources = {},
  resourceId,
  colorId,
}) => {
  const kind = resolveBackgroundKind(resources, resourceId);

  if (resourceId && (kind || colorId === undefined)) {
    return {
      resourceId,
      targetId: resolveBackgroundTargetId({ resourceId, kind }),
    };
  }

  if (colorId !== undefined) {
    return {
      resourceId: BACKGROUND_COLOR_ELEMENT_ID,
      targetId: BACKGROUND_COLOR_ELEMENT_ID,
    };
  }

  return {
    resourceId: undefined,
    targetId: undefined,
  };
};

const VOLUME_PERCENT_SCALE = 100;
const DEFAULT_AUTHORED_AUDIO_VOLUME = VOLUME_PERCENT_SCALE;
const BGM_CHANNEL_ID = "channel:bgm";
const MUSIC_ROOM_CHANNEL_ID = "channel:music-room";
const MUSIC_ROOM_SOUND_ID = "music-room:player";
const VOICE_CHANNEL_ID = "channel:voice";
const DEFAULT_SFX_CHANNEL_ID = "default";

const assertUniqueAudioIds = (items, kind, parent) => {
  const seenIds = new Set();

  items.forEach(({ id }) => {
    if (seenIds.has(id)) {
      const location = parent ? ` in ${parent}` : "";
      throw new Error(`Duplicate ${kind} id "${id}"${location}.`);
    }
    seenIds.add(id);
  });
};

const getLayeredVolume = (volume, runtimeVolume) => {
  return (volume * runtimeVolume) / VOLUME_PERCENT_SCALE;
};

const getRuntimeAudioVolume = (runtime = {}, field) =>
  runtime?.[field] ?? GLOBAL_RUNTIME_DEFAULTS[field];

const getEffectiveChannelVolume = (
  runtime = {},
  field,
  volume = DEFAULT_AUTHORED_AUDIO_VOLUME,
) => getLayeredVolume(volume, getRuntimeAudioVolume(runtime, field));

// Public video resources have no authored gain. A unity gain preserves the
// previous default output of 50 when the runtime preference is also 50.
const getVideoVolume = (volume, runtime, field) =>
  runtime?.muteAll === true
    ? 0
    : getEffectiveChannelVolume(
        runtime,
        field,
        volume ?? DEFAULT_AUTHORED_AUDIO_VOLUME,
      );

const createChannelNode = ({
  id,
  volume,
  muted,
  pan,
  loop,
  playback,
  interruption,
  children,
  runtime,
}) => {
  const channel = {
    id,
    type: "audio-channel",
    volume,
    muted: !!runtime?.muteAll || (muted ?? false),
    pan: pan ?? 0,
    children,
  };
  if (loop !== undefined) {
    channel.loop = loop;
  }
  if (playback !== undefined) {
    channel.playback = structuredClone(playback);
  }
  if (interruption !== undefined) {
    channel.interruption = interruption;
  }
  return channel;
};

const resolveSoundProperty = (sound, resource, property, fallback) => {
  if (sound[property] !== undefined) return sound[property];
  if (resource[property] !== undefined) return resource[property];
  return fallback;
};

const OPTIONAL_SOUND_PROPERTIES = [
  "muted",
  "pan",
  "playbackRate",
  "startAt",
  "endAt",
];

// `applyMix` composes any channel layers that the engine flattens into the
// sound node, such as the BGM channel mix. Boundary effects are compiled after
// it, so they play relative to the mix the node finally declares.
const createSoundNode = ({
  id,
  sound,
  resource,
  projectResources,
  soundPath = "sound",
  defaultLoop = false,
  skipTransitionsAndAnimations = false,
  applyMix = (node) => node,
}) => {
  const node = {
    id,
    type: "sound",
    src: resource.fileId,
    loop: resolveSoundProperty(sound, resource, "loop", defaultLoop),
    volume: resolveSoundProperty(
      sound,
      resource,
      "volume",
      DEFAULT_AUTHORED_AUDIO_VOLUME,
    ),
    startDelayMs: resolveSoundProperty(sound, resource, "startDelayMs", 0),
  };

  OPTIONAL_SOUND_PROPERTIES.forEach((property) => {
    const value = resolveSoundProperty(sound, resource, property, undefined);
    if (value !== undefined) node[property] = value;
  });
  if (sound.playback !== undefined) {
    node.playback = structuredClone(sound.playback);
  }
  applyMix(node);
  for (const field of ["beginEffect", "endEffect"]) {
    const effect = resolveSoundBoundaryEffect({
      selection: sound[field],
      selectionPath: `${soundPath}.${field}`,
      resources: projectResources,
      mix: node,
    });
    if (effect && !skipTransitionsAndAnimations) node[field] = effect;
  }

  const resolvedStartAt = node.startAt ?? 0;
  if (node.endAt !== undefined && node.endAt !== null) {
    if (node.endAt < resolvedStartAt) {
      throw new Error(
        `Sound "${id}" endAt (${node.endAt}) must be greater than or equal to startAt (${resolvedStartAt}).`,
      );
    }
  }

  return node;
};

// Flattens the BGM channel layer, including the persistent final values of the
// line's audio effect, into one rendered sound. resolveAudioEffects compiles
// effect keyframes against the same layers, so their endpoints match.
const applyBgmSoundMix = ({ node, bgm, sound, resource }) => {
  const channel = getBgmChannelMix(bgm);
  if (channel.volume !== undefined) {
    node.volume = composeAudioVolume(
      channel.volume,
      node.volume ?? DEFAULT_AUTHORED_AUDIO_VOLUME,
    );
  }

  const hasBgmMute = bgm.muted !== undefined;
  const hasSoundMute =
    sound.muted !== undefined || resource.muted !== undefined;
  if (hasBgmMute || hasSoundMute) {
    node.muted = bgm.muted === true || node.muted === true;
  }

  const hasSoundPan = sound.pan !== undefined || resource.pan !== undefined;
  if (channel.pan !== undefined || hasSoundPan) {
    node.pan = clampAudioPan((channel.pan ?? 0) + (node.pan ?? 0));
  }

  if (channel.playbackRate !== undefined) {
    node.playbackRate = (node.playbackRate ?? 1) * channel.playbackRate;
  }

  return node;
};

const createLayoutTemplateData = ({
  variables,
  imageGallery,
  musicRoom,
  sceneReplay,
  runtime,
  saveSlots = [],
  dialogueState,
  includeInactiveAdvDialogue = false,
  isLineCompleted,
  autoMode,
  skipMode,
  isChoiceVisible,
  isFormVisible,
  canRollback,
  confirmDialog,
  form,
  historyDialogue = [],
  characters = {},
  dialogueUIHidden,
  skipOnlyViewedLines,
  skipTransitionsAndAnimations,
} = {}) => {
  const resolvedRuntime = {
    dialogueTextSpeed: runtime?.dialogueTextSpeed ?? 50,
    autoForwardDelay: runtime?.autoForwardDelay ?? 1000,
    autoForwardSpeed: runtime?.autoForwardSpeed ?? 50,
    skipUnseenText: runtime?.skipUnseenText ?? false,
    skipTransitionsAndAnimations:
      runtime?.skipTransitionsAndAnimations ?? false,
    soundVolume: runtime?.soundVolume ?? 50,
    musicVolume: runtime?.musicVolume ?? 50,
    muteAll: runtime?.muteAll ?? false,
    localizationPackageId: runtime?.localizationPackageId ?? null,
    saveLoadPagination: runtime?.saveLoadPagination ?? 1,
    menuPage: runtime?.menuPage ?? "",
    menuEntryPoint: runtime?.menuEntryPoint ?? "",
    autoMode: runtime?.autoMode ?? autoMode ?? false,
    skipMode: runtime?.skipMode ?? skipMode ?? false,
    dialogueUIHidden: runtime?.dialogueUIHidden ?? dialogueUIHidden ?? false,
    isLineCompleted: runtime?.isLineCompleted ?? isLineCompleted ?? false,
  };
  const dialogue = createDialogueTemplateData({
    dialogueState,
    includeInactiveAdvDialogue,
    characters,
    variables,
    runtime: resolvedRuntime,
  });
  const templateData = {
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    localizationPackages: runtime?.localizationPackages ?? [],
    localizationPackageId: resolvedRuntime.localizationPackageId,
    runtime: resolvedRuntime,
    saveSlots,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    confirmDialog,
    form,
    historyDialogue,
    characters,
  };

  if (dialogue) {
    templateData.dialogue = dialogue;
    templateData.dialogueLines = dialogue.lines;
  }

  return templateData;
};

const SKIP_TEXT_REVEAL_SPEED = 100;

const normalizeTextRevealNodes = (node, transformTextRevealNode) => {
  if (Array.isArray(node)) {
    return node.map((item) =>
      normalizeTextRevealNodes(item, transformTextRevealNode),
    );
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const normalized = { ...node };

  Object.keys(normalized).forEach((key) => {
    normalized[key] = normalizeTextRevealNodes(
      normalized[key],
      transformTextRevealNode,
    );
  });

  if (normalized.type === "text-revealing") {
    return transformTextRevealNode(normalized);
  }

  return normalized;
};

const normalizeCompletedTextReveal = (node) =>
  normalizeTextRevealNodes(node, (textRevealNode) => ({
    ...textRevealNode,
    revealEffect: "none",
  }));

const normalizeSkipTextReveal = (node) =>
  normalizeTextRevealNodes(node, (textRevealNode) => {
    const resolvedBaseSpeed = Number(
      textRevealNode.speed ?? textRevealNode.displaySpeed,
    );
    const nextSpeed = Number.isFinite(resolvedBaseSpeed)
      ? Math.max(resolvedBaseSpeed, SKIP_TEXT_REVEAL_SPEED)
      : SKIP_TEXT_REVEAL_SPEED;

    return {
      ...textRevealNode,
      speed: nextSpeed,
      ...(Object.prototype.hasOwnProperty.call(textRevealNode, "displaySpeed")
        ? { displaySpeed: nextSpeed }
        : {}),
    };
  });

const settleTextRevealIfCompleted = (
  node,
  {
    isLineCompleted = false,
    skipMode = false,
    skipTransitionsAndAnimations = false,
  } = {},
) => {
  if (isLineCompleted || skipTransitionsAndAnimations) {
    return normalizeCompletedTextReveal(node);
  }

  if (skipMode) {
    return normalizeSkipTextReveal(node);
  }

  return node;
};

const createFullscreenClickBlocker = ({
  id,
  screen: currentScreen = { width: 1920, height: 1080 },
}) => ({
  id,
  type: "rect",
  fill: "transparent",
  width: currentScreen.width,
  height: currentScreen.height,
  x: 0,
  y: 0,
  click: {
    payload: {
      actions: {},
    },
  },
});

const tagBypassChoice = (node) => {
  if (Array.isArray(node)) {
    return node.map(tagBypassChoice);
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const taggedNode = {};
  for (const [key, value] of Object.entries(node)) {
    taggedNode[key] = tagBypassChoice(value);
  }

  const clickPayload = taggedNode.click?.payload;
  if (
    !clickPayload ||
    typeof clickPayload !== "object" ||
    Array.isArray(clickPayload)
  ) {
    return taggedNode;
  }

  const actions = clickPayload.actions;
  const nextLineAction =
    actions &&
    typeof actions === "object" &&
    !Array.isArray(actions) &&
    Object.prototype.hasOwnProperty.call(actions, "nextLine")
      ? {
          ...actions.nextLine,
          bypassChoice: true,
        }
      : undefined;

  return {
    ...taggedNode,
    click: {
      ...taggedNode.click,
      payload: {
        ...clickPayload,
        bypassChoice: true,
        ...(nextLineAction
          ? {
              actions: {
                ...actions,
                nextLine: nextLineAction,
              },
            }
          : {}),
      },
    },
  };
};

const FORM_EVENT_KEYS = new Set([
  "click",
  "change",
  "submit",
  "focusEvent",
  "blurEvent",
  "selectionChange",
  "compositionStart",
  "compositionUpdate",
  "compositionEnd",
]);

const FORM_ROLE_SUBMIT = "submit";

const mergeEventActions = (eventConfig, actions, options = {}) => {
  const payload =
    eventConfig?.payload &&
    typeof eventConfig.payload === "object" &&
    !Array.isArray(eventConfig.payload)
      ? eventConfig.payload
      : {};
  const existingActions =
    payload.actions && typeof payload.actions === "object"
      ? payload.actions
      : {};
  const nextActions =
    options.replaceActions === true
      ? actions
      : {
          ...existingActions,
          ...actions,
        };

  return {
    ...(eventConfig || {}),
    payload: {
      ...payload,
      actions: nextActions,
    },
  };
};

const enrichFormElements = (node, form, options = {}) => {
  if (Array.isArray(node)) {
    return node.map((item) => enrichFormElements(item, form, options));
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const isElementNode = typeof node.type === "string";
  const isSubmitRole = isElementNode && node.formRole === FORM_ROLE_SUBMIT;
  const inheritsSubmitRole = isElementNode && options.submitRoleAncestor;
  const childOptions =
    isSubmitRole || inheritsSubmitRole ? { submitRoleAncestor: true } : {};
  const enrichedNode = {};
  for (const [key, value] of Object.entries(node)) {
    enrichedNode[key] = enrichFormElements(
      value,
      form,
      key === "children" ? childOptions : {},
    );
  }

  let formNode = enrichedNode;

  if (formNode.type === "input" && typeof formNode.field === "string") {
    const field = form?.fields?.[formNode.field];

    if (field) {
      const updateFormField = {
        updateFormField: {
          formKey: form.key,
          field: field.id,
          value: "_event.value",
        },
      };

      formNode = {
        ...formNode,
        value: field.value,
        placeholder:
          formNode.placeholder === undefined
            ? field.placeholder
            : formNode.placeholder,
        multiline:
          formNode.multiline === undefined
            ? field.multiline
            : formNode.multiline,
        ...(formNode.maxLength === undefined && field.maxLength !== undefined
          ? { maxLength: field.maxLength }
          : {}),
        change: mergeEventActions(formNode.change, updateFormField),
        submit: mergeEventActions(formNode.submit, form.submitActions),
      };
    }
  }

  if (formNode.formRole === FORM_ROLE_SUBMIT || inheritsSubmitRole) {
    return {
      ...formNode,
      click: mergeEventActions(formNode.click, form.submitActions, {
        replaceActions: true,
      }),
    };
  }

  return formNode;
};

const tagFormInteractionSource = (node, form) => {
  if (Array.isArray(node)) {
    return node.map((item) => tagFormInteractionSource(item, form));
  }

  if (!node || typeof node !== "object") {
    return node;
  }

  const taggedNode = {};
  for (const [key, value] of Object.entries(node)) {
    taggedNode[key] = tagFormInteractionSource(value, form);
  }

  for (const eventKey of FORM_EVENT_KEYS) {
    const payload = taggedNode[eventKey]?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      continue;
    }

    taggedNode[eventKey] = {
      ...taggedNode[eventKey],
      payload: {
        ...payload,
        _interactionSource: "form",
      },
    };
  }

  return taggedNode;
};

const createDialogueCharacterTemplateData = ({
  characterId,
  character,
  characterName,
  characters = {},
  variables = {},
} = {}) => {
  const resourceCharacter = characterId ? characters?.[characterId] : undefined;
  const resolvedName = resolveCharacterDisplayName({
    characterId,
    character,
    characterName,
    characters,
    variables,
  });

  return {
    ...(resourceCharacter || {}),
    ...(character || {}),
    name: resolvedName,
  };
};

const createHistoryDialogueTemplateData = (
  dialogueHistory = [],
  characters = {},
  variables = {},
) => {
  return dialogueHistory.map((item) => {
    const character = createDialogueCharacterTemplateData({
      characterId: item.characterId,
      character: item.character,
      characterName: item.characterName,
      characters,
      variables,
    });
    const text =
      typeof item.text === "string"
        ? item.text
        : Array.isArray(item.content)
          ? item.content.map((part) => part?.text ?? "").join("")
          : "";

    return {
      ...item,
      text,
      character,
      characterName: character.name,
    };
  });
};

const hasActiveDialogueTemplateData = (dialogueState) => {
  if (!dialogueState) {
    return false;
  }

  // ADV keeps a persisted shell between lines so dialogue UI can remain mounted,
  // but generic templated layouts should only see active dialogue content.
  if (dialogueState.mode === "adv" && dialogueState.content === undefined) {
    return false;
  }

  return true;
};

const createDialogueTemplateData = ({
  dialogueState,
  includeInactiveAdvDialogue = false,
  characters = {},
  variables,
  runtime,
} = {}) => {
  if (
    !includeInactiveAdvDialogue &&
    !hasActiveDialogueTemplateData(dialogueState)
  ) {
    return undefined;
  }

  const dialogueContent =
    dialogueState.content === undefined
      ? [{ text: "" }]
      : ensureDialogueContentItems(dialogueState.content, "dialogue.content");
  const initialRevealedCharacters =
    dialogueState.content === undefined
      ? 0
      : getDialogueContentTextLength({
          content: dialogueState.initialRevealedContent,
          path: "dialogue.initialRevealedContent",
          variables,
          runtime,
        });
  const runtimeDialogueTextSpeed =
    runtime?.dialogueTextSpeed ?? GLOBAL_RUNTIME_DEFAULTS.dialogueTextSpeed;
  const textSpeed = dialogueState.textSpeed ?? runtimeDialogueTextSpeed;
  const dialogueLines = (dialogueState.lines || []).map((line, index) => {
    const lineContent = ensureDialogueContentItems(
      line.content,
      `dialogue.lines[${index}].content`,
    );
    const character = createDialogueCharacterTemplateData({
      characterId: line.characterId,
      character: line.character,
      characterName: line.characterName,
      characters,
      variables,
    });

    return {
      ...line,
      textSpeed: line.textSpeed ?? runtimeDialogueTextSpeed,
      content: lineContent.map((item) => ({
        ...item,
        text: interpolateDialogueText(item.text, { variables, runtime }),
      })),
      character,
      characterName: character.name,
    };
  });
  const character = createDialogueCharacterTemplateData({
    characterId: dialogueState.characterId,
    character: dialogueState.character,
    characters,
    variables,
  });

  return {
    characterId: dialogueState.characterId,
    persistCharacter: dialogueState.persistCharacter,
    persistSprite: dialogueState.persistSprite,
    character,
    textSpeed,
    content: dialogueContent.map((item) => ({
      ...item,
      text: interpolateDialogueText(item.text, { variables, runtime }),
    })),
    initialRevealedCharacters,
    lines: dialogueLines,
  };
};

const renderTemplatedLayoutContainer = ({
  state,
  container,
  resources,
  templateData,
  layoutInstanceState,
  isLineCompleted = false,
  skipMode = false,
  skipTransitionsAndAnimations = false,
}) => {
  const processedContainer = renderLayoutTemplate(container, templateData);
  processedContainer.children = registerLayoutInstanceElements({
    state,
    elements: processedContainer.children,
    layoutInstanceState,
    rootId: container.id,
  });

  return resolveLayoutResourceIds(
    settleTextRevealIfCompleted(processedContainer, {
      isLineCompleted,
      skipMode,
      skipTransitionsAndAnimations,
    }),
    resources,
  );
};

const toKeyboardPayload = (value, fallback = {}) => {
  if (value?.payload && typeof value.payload === "object") {
    return structuredClone(value.payload);
  }

  if (value?.actions && typeof value.actions === "object") {
    return {
      actions: structuredClone(value.actions),
    };
  }

  return structuredClone(fallback);
};

const assignRenderStateKeyboardPhase = ({
  renderStateKeyboard,
  keyboard,
  phase,
}) => {
  if (!keyboard || typeof keyboard !== "object" || Array.isArray(keyboard)) {
    return;
  }

  Object.entries(keyboard).forEach(([key, value]) => {
    const currentEntry = renderStateKeyboard[key] ?? {};
    const phasedValue = phase === "keydown" ? value?.keydown : value?.keyup;

    if (phase === "keydown" && phasedValue && typeof phasedValue === "object") {
      renderStateKeyboard[key] = {
        ...currentEntry,
        keydown: {
          payload: toKeyboardPayload(phasedValue),
        },
      };
      if (value?.keyup && typeof value.keyup === "object") {
        renderStateKeyboard[key].keyup = {
          payload: toKeyboardPayload(value.keyup),
        };
      }
      return;
    }

    renderStateKeyboard[key] = {
      ...currentEntry,
      [phase]: {
        payload: toKeyboardPayload(value),
      },
    };
  });
};

const toRenderStateKeyboard = (keyboard = {}, keyup = {}) => {
  const renderStateKeyboard = {};

  assignRenderStateKeyboardPhase({
    renderStateKeyboard,
    keyboard,
    phase: "keydown",
  });
  assignRenderStateKeyboardPhase({
    renderStateKeyboard,
    keyboard: keyup,
    phase: "keyup",
  });

  return Object.keys(renderStateKeyboard).length > 0
    ? renderStateKeyboard
    : undefined;
};

/**
 * Helper to push animations based on previous and current state
 * @param {Object} params
 * @param {Array} params.animations - The animations array to push to
 * @param {Object} params.animationsDef - Animation selection definition
 * @param {Object} params.resources - The resources object containing animations
 * @param {string|undefined} params.previousResourceId - Previous resource ID
 * @param {string|undefined} params.currentResourceId - Current resource ID
 * @param {string|undefined} params.previousTargetId - Previous target element ID
 * @param {string|undefined} params.currentTargetId - Current target element ID
 * @param {string} params.animationPath - Source path for error reporting
 * @param {string} params.idPrefix - Prefix for animation IDs
 */
const createAnimationInstances = ({
  animationsDef,
  resources,
  previousResourceId,
  currentResourceId,
  previousTargetId,
  currentTargetId,
  animationPath,
  idPrefix,
}) => {
  if (!animationsDef) {
    return [];
  }

  const animationInstances = [];
  const appendAnimationInstance = ({ instanceId, targetId }) => {
    const animationInstance = createAnimationInstanceIfPossible({
      resources,
      animationId,
      playback,
      instanceId,
      targetId,
      animationPath,
    });

    if (animationInstance) {
      animationInstances.push(animationInstance);
    }
  };

  const hasPrevious =
    previousResourceId !== undefined &&
    previousResourceId !== null &&
    previousResourceId !== false;
  const hasCurrent =
    currentResourceId !== undefined &&
    currentResourceId !== null &&
    currentResourceId !== false;
  const sharedTarget =
    previousTargetId && currentTargetId && previousTargetId === currentTargetId;

  assertNoLegacyAnimationLifecycleConfig(animationsDef, animationPath);

  const animationId = resolveAnimationResourceId(animationsDef);
  const playback = resolveAnimationPlayback(animationsDef);
  const animation = getOwnProperty(resources?.animations, animationId);
  const animationType = getAnimationType(animation, {
    animationId,
    animationPath,
  });
  if (animationType === "update") {
    if (hasCurrent && currentTargetId) {
      appendAnimationInstance({
        instanceId: `${idPrefix}-animation-update`,
        targetId: currentTargetId,
      });
    } else if (hasPrevious && previousTargetId) {
      appendAnimationInstance({
        instanceId: `${idPrefix}-animation-update`,
        targetId: previousTargetId,
      });
    }

    return animationInstances;
  }

  if (animationType === "transition") {
    const sharedTransitionInstanceId = `${idPrefix}-animation-transition`;
    const enterTransitionInstanceId =
      playback?.continuity === "persistent"
        ? sharedTransitionInstanceId
        : `${idPrefix}-animation-in`;

    if (hasPrevious && hasCurrent && sharedTarget) {
      appendAnimationInstance({
        instanceId: sharedTransitionInstanceId,
        targetId: currentTargetId,
      });

      return animationInstances;
    }

    if (hasPrevious) {
      appendAnimationInstance({
        instanceId: `${idPrefix}-animation-out`,
        targetId: previousTargetId,
      });
    }

    if (hasCurrent) {
      appendAnimationInstance({
        instanceId: enterTransitionInstanceId,
        targetId: currentTargetId,
      });
    }
  }

  return animationInstances;
};

export const createInitialState = () => {
  return {
    elements: [
      {
        id: "story",
        type: "container",
        x: 0,
        y: 0,
        children: [],
      },
    ],
    animations: [],
    audio: [],
    global: {},
  };
};

const getLayoutContainerSize = (layout, screen, label) => {
  for (const field of ["width", "height"]) {
    const value = layout[field];
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    ) {
      throw new Error(`${label}${field} must be a positive number`);
    }
  }

  return {
    width: layout.width ?? screen?.width ?? 1920,
    height: layout.height ?? screen?.height ?? 1080,
  };
};

export const addBackgroundOrCg = (
  state,
  {
    presentationState,
    previousPresentationState,
    currentLineActions,
    resources = {},
    screen = { width: 1920, height: 1080 },
    isLineCompleted,
    skipTransitionsAndAnimations,
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    activePersistentAnimations,
    restoredPersistentAnimations,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    saveSlots = [],
    layoutInstanceState,
  },
) => {
  const { elements, animations } = state;
  if (presentationState.background) {
    const isBackgroundAnimationAuthoredOnCurrentLine =
      currentLineActions === undefined
        ? true
        : hasOwnProperty(currentLineActions?.background ?? {}, "animations");

    // Find the story container
    const storyContainer = elements.find((el) => el.id === "story");
    if (!storyContainer) {
      return state;
    }
    const authoredBackgroundTransform = getBackgroundTransform(
      resources,
      presentationState.background,
    );
    const hasAuthoredBackgroundTransform =
      authoredBackgroundTransform ||
      hasBackgroundTransformOverrides(presentationState.background);

    const previousBackgroundResourceId =
      previousPresentationState?.background?.resourceId;
    const previousBackgroundColorId =
      previousPresentationState?.background?.colorId;
    const currentBackgroundResourceId =
      presentationState.background.resourceId ??
      (presentationState.background.animations
        ? previousBackgroundResourceId
        : undefined);
    const currentBackgroundColorId =
      presentationState.background.colorId ??
      (presentationState.background.animations
        ? previousBackgroundColorId
        : undefined);
    const currentHasRenderableBackgroundResource =
      hasRenderableBackgroundResource(resources, currentBackgroundResourceId);
    const backgroundForColorElement = {
      ...presentationState.background,
      colorId: currentBackgroundColorId,
    };

    if (
      currentBackgroundColorId !== undefined ||
      currentHasRenderableBackgroundResource
    ) {
      storyContainer.children.push(
        createBackgroundColorElement({
          resources,
          background: backgroundForColorElement,
          screen,
          includeAlpha: !currentHasRenderableBackgroundResource,
        }),
      );
    }

    if (currentBackgroundResourceId) {
      const { images = {}, videos = {}, spritesheets = {} } = resources;
      const backgroundKind = resolveBackgroundKind(
        resources,
        currentBackgroundResourceId,
      );
      let background;
      if (backgroundKind === "sprite") {
        background = images[currentBackgroundResourceId];
      } else if (backgroundKind === "video") {
        background = videos[currentBackgroundResourceId];
      } else if (backgroundKind === "spritesheet-animation") {
        background = spritesheets[currentBackgroundResourceId];
      }
      if (background) {
        const isVideo = backgroundKind === "video";
        const isSpritesheet = backgroundKind === "spritesheet-animation";
        const backgroundTransform = {
          x: (screen?.width ?? 1920) / 2,
          y: (screen?.height ?? 1080) / 2,
          anchorX: 0.5,
          anchorY: 0.5,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          ...authoredBackgroundTransform,
        };
        const elementTransform = {
          ...getBackgroundAppearance(presentationState.background, {
            includeDefaultAlpha: true,
          }),
          ...getElementTransform(
            backgroundTransform,
            presentationState.background,
          ),
        };
        let element;

        if (isSpritesheet) {
          element = createAnimatedSpriteElement({
            id: resolveBackgroundTargetId({
              resourceId: currentBackgroundResourceId,
              kind: backgroundKind,
            }),
            resourceId: currentBackgroundResourceId,
            spritesheet: background,
            animationName: presentationState.background.animationName,
            animationSpeed: presentationState.background.animationSpeed,
            loop: presentationState.background.loop,
            transform: elementTransform,
          });
        } else {
          element = {
            id: resolveBackgroundTargetId({
              resourceId: currentBackgroundResourceId,
              kind: backgroundKind,
            }),
            type: isVideo ? "video" : "sprite",
            src: background.fileId,
            ...getMediaResourceSize(
              background,
              isVideo ? "Video" : "Image",
              currentBackgroundResourceId,
            ),
            ...elementTransform,
          };
        }

        if (isVideo) {
          element.loop = presentationState.background.loop ?? false;
          element.volume = getVideoVolume(
            background.volume,
            runtime,
            "musicVolume",
          );
        }

        if (element) {
          storyContainer.children.push(element);
        }
      }
    }

    if (currentBackgroundResourceId) {
      const { layouts = {} } = resources;
      const layout = layouts[currentBackgroundResourceId];
      if (layout) {
        const { width, height } = getLayoutContainerSize(
          layout,
          screen,
          `Layout "${currentBackgroundResourceId}" `,
        );
        const bgContainer = {
          id: resolveBackgroundTargetId({
            resourceId: currentBackgroundResourceId,
            kind: "container",
          }),
          type: "container",
          width,
          height,
          children: layout.elements,
          ...getBackgroundAppearance(presentationState.background),
        };
        if (hasAuthoredBackgroundTransform) {
          Object.assign(
            bgContainer,
            getElementTransform(
              {
                x: 0,
                y: 0,
                anchorX: 0,
                anchorY: 0,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                ...authoredBackgroundTransform,
              },
              presentationState.background,
            ),
          );
        }
        const processedContainer = renderLayoutTemplate(
          bgContainer,
          createLayoutTemplateData({
            variables,
            imageGallery,
            musicRoom,
            sceneReplay,
            runtime,
            saveSlots,
            dialogueState: presentationState.dialogue,
            isLineCompleted,
            autoMode,
            skipMode,
            isChoiceVisible,
            isFormVisible,
            canRollback,
            form,
            characters: resources.characters || {},
            skipTransitionsAndAnimations,
          }),
        );
        processedContainer.children = registerLayoutInstanceElements({
          state,
          elements: processedContainer.children,
          layoutInstanceState,
          rootId: bgContainer.id,
        });
        storyContainer.children.push(
          resolveLayoutResourceIds(
            settleTextRevealIfCompleted(processedContainer, {
              isLineCompleted,
              skipMode,
              skipTransitionsAndAnimations,
            }),
            resources,
          ),
        );
      }
    }

    const previousBackgroundAnimationTarget = resolveBackgroundAnimationTarget({
      resources,
      resourceId: previousBackgroundResourceId,
      colorId: previousBackgroundColorId,
    });
    const currentBackgroundAnimationTarget = resolveBackgroundAnimationTarget({
      resources,
      resourceId: currentBackgroundResourceId,
      colorId: currentBackgroundColorId,
    });
    const backgroundAnimationInstances = createAnimationInstances({
      animationsDef: presentationState.background.animations,
      resources,
      previousResourceId: previousBackgroundAnimationTarget.resourceId,
      currentResourceId: currentBackgroundAnimationTarget.resourceId,
      previousTargetId: previousBackgroundAnimationTarget.targetId,
      currentTargetId: currentBackgroundAnimationTarget.targetId,
      animationPath: "background.animations",
      idPrefix: "bg-cg",
    });

    if (
      shouldEmitAnimationSelection({
        animationInstances: backgroundAnimationInstances,
        isLineCompleted,
        skipTransitionsAndAnimations,
        activePersistentAnimations,
        restoredPersistentAnimations,
        isAuthoredOnCurrentLine: isBackgroundAnimationAuthoredOnCurrentLine,
      })
    ) {
      animations.push(...backgroundAnimationInstances);
    }
  }
  return state;
};

/**
 *
 * @param {Object} params
 */
export const addCharacters = (
  state,
  {
    presentationState,
    previousPresentationState,
    currentLineActions,
    resources,
    isLineCompleted,
    skipTransitionsAndAnimations,
    activePersistentAnimations,
    restoredPersistentAnimations,
  },
) => {
  const { elements, animations } = state;
  if (presentationState.character && resources) {
    // Find the story container
    const storyContainer = elements.find((el) => el.id === "story");
    if (!storyContainer) return state;

    const items = presentationState.character.items || [];
    const previousItems = previousPresentationState?.character?.items || [];
    const duplicateCharacterIds = getDuplicateItemIds(items);
    const previousDuplicateCharacterIds = getDuplicateItemIds(previousItems);
    const previousItemIndexesById = new Map();
    const itemOccurrenceIndexesById = new Map();

    for (let i = 0; i < previousItems.length; i++) {
      const previousItem = previousItems[i];
      const indexes = previousItemIndexesById.get(previousItem.id) ?? [];
      indexes.push(i);
      previousItemIndexesById.set(previousItem.id, indexes);
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const { transformId, sprites } = item;

      const itemOccurrenceIndex = itemOccurrenceIndexesById.get(item.id) ?? 0;
      itemOccurrenceIndexesById.set(item.id, itemOccurrenceIndex + 1);
      const previousItemIndex =
        previousItemIndexesById.get(item.id)?.[itemOccurrenceIndex] ?? -1;
      const previousItem = previousItems[previousItemIndex];
      const previousHasSprites =
        previousItem?.sprites && previousItem.sprites.length > 0;
      const currentHasSprites = sprites && sprites.length > 0;
      const previousContainerId =
        previousItemIndex >= 0
          ? getCharacterContainerId(
              previousItem,
              previousItemIndex,
              previousDuplicateCharacterIds,
            )
          : undefined;
      const currentContainerId = currentHasSprites
        ? getCharacterContainerId(item, i, duplicateCharacterIds)
        : undefined;
      const isAnimationAuthoredOnCurrentLine =
        isItemAnimationAuthoredOnCurrentLine(
          currentLineActions,
          "character",
          item.id,
          i,
          items,
        );

      const characterAnimationInstances = createAnimationInstances({
        animationsDef: item.animations,
        resources,
        previousResourceId: previousContainerId,
        currentResourceId: currentContainerId,
        previousTargetId: previousContainerId,
        currentTargetId: currentContainerId,
        animationPath: `character.items[${i}].animations`,
        idPrefix: currentContainerId ?? previousContainerId ?? `character-${i}`,
      });

      if (
        item.animations &&
        !sprites &&
        !transformId &&
        previousHasSprites &&
        shouldEmitAnimationSelection({
          animationInstances: characterAnimationInstances,
          isLineCompleted,
          skipTransitionsAndAnimations,
          activePersistentAnimations,
          restoredPersistentAnimations,
          isAuthoredOnCurrentLine: isAnimationAuthoredOnCurrentLine,
        })
      ) {
        animations.push(...characterAnimationInstances);
        continue;
      }

      // Animation-only character diffs are valid for removals/updates.
      // They don't create a new container by themselves.
      if (item.animations && !sprites && !transformId) {
        continue;
      }

      // Skip items without required properties for creating containers
      if (!sprites || sprites.length === 0 || !transformId) {
        console.warn("Character item missing sprites or transformId:", item);
        continue;
      }

      const transform = getOwnProperty(resources.transforms, transformId);
      if (!transform) {
        console.warn("Transform not found:", transformId);
        continue;
      }
      const characterContainer = {
        type: "container",
        id: currentContainerId,
        ...getElementTransform(transform, item),
        ...getItemAppearance(item),
        children: [],
      };
      // The item id names the character resource the item shows.
      const characterScale = getCharacterScale(resources, item.id);

      for (const sprite of sprites) {
        const spriteLayer = createCharacterSpriteLayerElement({
          id: `${currentContainerId}-${sprite.id}`,
          item: sprite,
          resources,
          scale: characterScale,
        });
        if (!spriteLayer) {
          continue;
        }

        characterContainer.children.push(spriteLayer);
      }

      storyContainer.children.push(characterContainer);

      // Add animation support (except out, which is handled above)
      if (
        shouldEmitAnimationSelection({
          animationInstances: characterAnimationInstances,
          isLineCompleted,
          skipTransitionsAndAnimations,
          activePersistentAnimations,
          restoredPersistentAnimations,
          isAuthoredOnCurrentLine: isAnimationAuthoredOnCurrentLine,
        })
      ) {
        animations.push(...characterAnimationInstances);
      }
    }
  }
  return state;
};

const assertVisualLayer = (layer, path) => {
  if (!VISUAL_LAYER_VALUES.includes(layer)) {
    throw new Error(
      `${path} must be one of: ${VISUAL_LAYER_VALUES.join(", ")}.`,
    );
  }
};

const resolveVisualItemLayer = (item, previousItem) => {
  const hasCurrentSubject =
    !!item.resourceId ||
    hasCompleteVisualText(item) ||
    hasCompleteVisualLayout(item);
  const layer =
    item.layer ??
    (!hasCurrentSubject ? previousItem?.layer : undefined) ??
    DEFAULT_VISUAL_LAYER;

  assertVisualLayer(layer, `Visual item "${item.id}" layer`);

  return layer;
};

/**
 *
 * @param {Object} params
 */
export const addVisuals = (
  state,
  {
    presentationState,
    previousPresentationState,
    currentLineActions,
    resources,
    screen,
    isLineCompleted,
    skipTransitionsAndAnimations,
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    activePersistentAnimations,
    restoredPersistentAnimations,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    saveSlots = [],
    visualLayer,
    layoutInstanceState,
  },
) => {
  const { elements, animations } = state;
  if (presentationState.visual && resources) {
    // Find the story container
    const storyContainer = elements.find((el) => el.id === "story");
    if (!storyContainer) return state;

    const items = presentationState.visual.items;
    const previousItems = previousPresentationState?.visual?.items || [];
    const visualTemplateData = createLayoutTemplateData({
      variables,
      imageGallery,
      musicRoom,
      sceneReplay,
      runtime,
      saveSlots,
      dialogueState: presentationState.dialogue,
      isLineCompleted,
      autoMode,
      skipMode,
      isChoiceVisible,
      isFormVisible,
      canRollback,
      form,
      characters: resources.characters || {},
      skipTransitionsAndAnimations,
    });

    if (visualLayer !== undefined) {
      assertVisualLayer(visualLayer, "visualLayer");
    }

    for (const [itemIndex, item] of items.entries()) {
      const previousItem = previousItems.find((p) => p.id === item.id);
      const isAnimationAuthoredOnCurrentLine =
        isItemAnimationAuthoredOnCurrentLine(
          currentLineActions,
          "visual",
          item.id,
          itemIndex,
          items,
        );
      const itemLayer = resolveVisualItemLayer(item, previousItem);

      if (visualLayer !== undefined && itemLayer !== visualLayer) {
        continue;
      }

      assertVisualItemConfig(item);

      if (item.layout) {
        const transform = getVisualLayoutTransform(resources, item, screen);
        const { width, height } = getLayoutContainerSize(
          item.layout,
          screen,
          `Visual item "${item.id}" layout.`,
        );
        const visualContainer = {
          id: `visual-${item.id}`,
          type: "container",
          width,
          height,
          children: structuredClone(item.layout.elements),
          ...getElementTransform(transform, item),
        };
        Object.assign(visualContainer, getItemAppearance(item));

        storyContainer.children.push(
          renderTemplatedLayoutContainer({
            state,
            container: visualContainer,
            resources,
            templateData: visualTemplateData,
            layoutInstanceState,
            isLineCompleted,
            skipMode,
            skipTransitionsAndAnimations,
          }),
        );
      }

      if (item.text) {
        const transform = getRequiredVisualTransform(resources, item);
        const textElement = {
          ...structuredClone(item.text),
          id: `visual-${item.id}`,
          type: "text",
          ...getElementTransform(transform, item),
        };
        Object.assign(textElement, getItemAppearance(item));

        storyContainer.children.push(
          resolveLayoutResourceIds(
            renderLayoutTemplate(textElement, visualTemplateData),
            resources,
          ),
        );
      }

      if (item.resourceId) {
        const { images = {}, videos = {}, spritesheets = {} } = resources;

        const spritesheet = spritesheets[item.resourceId];
        if (spritesheet) {
          const transform = getRequiredVisualTransform(resources, item);
          const itemAppearance = getItemAppearance(item);
          const element = createAnimatedSpriteElement({
            id: `visual-${item.id}`,
            resourceId: item.resourceId,
            spritesheet,
            animationName: item.animationName,
            animationSpeed: item.animationSpeed,
            loop: item.loop,
            width: item.width,
            height: item.height,
            transform: {
              ...getElementTransform(transform, item),
              alpha: itemAppearance.alpha ?? item.alpha ?? 1,
              ...(itemAppearance.blur ? { blur: itemAppearance.blur } : {}),
              ...(itemAppearance.filters
                ? { filters: itemAppearance.filters }
                : {}),
            },
          });
          if (element) {
            storyContainer.children.push(structuredClone(element));
          }
        } else {
          let resource = images[item.resourceId] || videos[item.resourceId];

          if (resource) {
            const isVideo = videos[item.resourceId] !== undefined;
            const transform = getRequiredVisualTransform(resources, item);
            const element = {
              id: `visual-${item.id}`,
              type: isVideo ? "video" : "sprite",
              src: resource.fileId,
              ...getMediaResourceSize(
                resource,
                isVideo ? "Video" : "Image",
                item.resourceId,
              ),
              ...getElementTransform(transform, item),
            };
            Object.assign(element, getItemAppearance(item));

            if (isVideo) {
              element.loop = resource.loop ?? false;
              element.volume = getVideoVolume(
                resource.volume,
                runtime,
                "soundVolume",
              );
            }

            storyContainer.children.push(element);
          }
        }
      }

      const hasMediaResource = !!(
        getOwnProperty(resources.spritesheets, item.resourceId) ||
        getOwnProperty(resources.images, item.resourceId) ||
        getOwnProperty(resources.videos, item.resourceId)
      );
      if (item.resourceId && !hasMediaResource) {
        const particle = getOwnProperty(resources.particles, item.resourceId);

        if (particle) {
          storyContainer.children.push(
            createParticleVisualElement({ item, particle, resources }),
          );
        }
      }

      const hasParticleResource = !!getOwnProperty(
        resources.particles,
        item.resourceId,
      );
      if (item.resourceId && !hasMediaResource && !hasParticleResource) {
        const { layouts = {} } = resources;
        let layout = getOwnProperty(layouts, item.resourceId);

        if (layout) {
          const transform = getVisualLayoutTransform(resources, item, screen);
          const { width, height } = getLayoutContainerSize(
            layout,
            screen,
            `Layout "${item.resourceId}" `,
          );
          const visualContainer = {
            id: `visual-${item.id}`,
            type: "container",
            width,
            height,
            children: structuredClone(layout.elements),
            ...getElementTransform(transform, item),
          };
          Object.assign(visualContainer, getItemAppearance(item));
          const processedContainer = renderLayoutTemplate(
            visualContainer,
            visualTemplateData,
          );
          processedContainer.children = registerLayoutInstanceElements({
            state,
            elements: processedContainer.children,
            layoutInstanceState,
            rootId: visualContainer.id,
          });
          storyContainer.children.push(
            resolveLayoutResourceIds(
              settleTextRevealIfCompleted(processedContainer, {
                isLineCompleted,
                skipMode,
                skipTransitionsAndAnimations,
              }),
              resources,
            ),
          );
        }
      }

      const previousVisualSubjectKey = getVisualSubjectKey(previousItem);
      const currentVisualSubjectKey = getVisualSubjectKey(item);
      const visualAnimationInstances = createAnimationInstances({
        animationsDef: item.animations,
        resources,
        previousResourceId: previousVisualSubjectKey,
        currentResourceId: currentVisualSubjectKey,
        previousTargetId: previousVisualSubjectKey
          ? `visual-${item.id}`
          : undefined,
        currentTargetId: currentVisualSubjectKey
          ? `visual-${item.id}`
          : undefined,
        animationPath: `visual.items[${item.id}].animations`,
        idPrefix: item.id,
      });

      if (
        shouldEmitAnimationSelection({
          animationInstances: visualAnimationInstances,
          isLineCompleted,
          skipTransitionsAndAnimations,
          activePersistentAnimations,
          restoredPersistentAnimations,
          isAuthoredOnCurrentLine: isAnimationAuthoredOnCurrentLine,
        })
      ) {
        animations.push(...visualAnimationInstances);
      }
    }
  }
  return state;
};

const DIALOGUE_CHARACTER_SPRITE_CONTAINER_ID = "dialogue-character-sprite";

const addDialogueCharacterSprite = (
  state,
  {
    presentationState,
    previousPresentationState,
    resources = {},
    isLineCompleted,
    skipTransitionsAndAnimations,
    activePersistentAnimations,
  },
) => {
  const { animations } = state;
  const storyContainer = getStoryContainer(state.elements);
  if (!storyContainer) {
    return state;
  }

  const sprite = presentationState.dialogue?.character?.sprite;
  const previousSprite = previousPresentationState?.dialogue?.character?.sprite;
  const hasCurrentSprite = hasRenderableDialogueCharacterSprite(sprite);
  const hasPreviousSprite =
    hasRenderableDialogueCharacterSprite(previousSprite);
  const spriteAnimationInstances = createAnimationInstances({
    animationsDef: sprite?.animations,
    resources,
    previousResourceId: hasPreviousSprite
      ? DIALOGUE_CHARACTER_SPRITE_CONTAINER_ID
      : undefined,
    currentResourceId: hasCurrentSprite
      ? DIALOGUE_CHARACTER_SPRITE_CONTAINER_ID
      : undefined,
    previousTargetId: hasPreviousSprite
      ? DIALOGUE_CHARACTER_SPRITE_CONTAINER_ID
      : undefined,
    currentTargetId: hasCurrentSprite
      ? DIALOGUE_CHARACTER_SPRITE_CONTAINER_ID
      : undefined,
    animationPath: "dialogue.character.sprite.animations",
    idPrefix: "dialogue-character-sprite",
  });

  if (!hasCurrentSprite) {
    if (
      sprite?.animations &&
      hasPreviousSprite &&
      shouldEmitAnimationSelection({
        animationInstances: spriteAnimationInstances,
        isLineCompleted,
        skipTransitionsAndAnimations,
        activePersistentAnimations,
      })
    ) {
      animations.push(...spriteAnimationInstances);
    }
    return state;
  }

  const transform = getOwnProperty(resources.transforms, sprite.transformId);
  if (!transform) {
    console.warn("Transform not found:", sprite.transformId);
    return state;
  }

  const spriteContainer = {
    type: "container",
    id: DIALOGUE_CHARACTER_SPRITE_CONTAINER_ID,
    ...getElementTransform(transform),
    children: [],
  };
  // The sprite group names its own character, because it can outlast the
  // speaker it was authored with and can show a different character.
  if (
    sprite.characterId !== undefined &&
    !getOwnProperty(resources.characters, sprite.characterId)
  ) {
    console.warn("Character not found:", sprite.characterId);
  }
  const characterScale = getCharacterScale(resources, sprite.characterId);

  for (const item of sprite.items) {
    const spriteLayer = createCharacterSpriteLayerElement({
      id: `${DIALOGUE_CHARACTER_SPRITE_CONTAINER_ID}-${item.id}`,
      item,
      resources,
      scale: characterScale,
    });
    if (!spriteLayer) {
      continue;
    }

    spriteContainer.children.push(spriteLayer);
  }

  storyContainer.children.push(spriteContainer);

  if (
    shouldEmitAnimationSelection({
      animationInstances: spriteAnimationInstances,
      isLineCompleted,
      skipTransitionsAndAnimations,
      activePersistentAnimations,
    })
  ) {
    animations.push(...spriteAnimationInstances);
  }

  return state;
};

/**
 *
 * @param {Object} params
 */
export const addDialogue = (
  state,
  {
    presentationState,
    previousPresentationState,
    resources = {},
    dialogueUIHidden,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    skipOnlyViewedLines,
    isLineCompleted,
    skipTransitionsAndAnimations,
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    activePersistentAnimations,
    saveSlots = [],
    layoutInstanceState,
  },
) => {
  const { elements, animations } = state;

  if (!presentationState.dialogue) {
    return state;
  }

  if (dialogueUIHidden) {
    return state;
  }

  // Find the story container
  const storyContainer = elements.find((el) => el.id === "story");
  if (!storyContainer) return state;

  // Handle dialogue UI elements from dialogue.ui.resourceId
  if (
    presentationState.dialogue.ui &&
    presentationState.dialogue.ui.resourceId
  ) {
    const { layouts = {} } = resources;
    const uiLayout = layouts[presentationState.dialogue.ui.resourceId];
    if (uiLayout) {
      const wrappedTemplate = { elements: uiLayout.elements };
      const templateData = createLayoutTemplateData({
        variables,
        imageGallery,
        musicRoom,
        sceneReplay,
        runtime,
        saveSlots,
        dialogueState: presentationState.dialogue,
        includeInactiveAdvDialogue: true,
        isLineCompleted,
        autoMode,
        skipMode,
        isChoiceVisible,
        isFormVisible,
        canRollback,
        form,
        characters: resources.characters || {},
        dialogueUIHidden,
        skipOnlyViewedLines,
        skipTransitionsAndAnimations,
      });

      const result = renderLayoutTemplate(wrappedTemplate, templateData);
      const uiElements = resolveLayoutResourceIds(
        settleTextRevealIfCompleted(
          registerLayoutInstanceElements({
            state,
            elements: result?.elements,
            layoutInstanceState,
            rootId: "dialogue-container",
          }),
          {
            isLineCompleted,
            skipMode,
            skipTransitionsAndAnimations,
          },
        ),
        resources,
      );

      if (Array.isArray(uiElements)) {
        for (const element of uiElements) {
          storyContainer.children.push(element);
        }
      } else if (uiElements) {
        storyContainer.children.push(uiElements);
      }
    }
  }

  addDialogueCharacterSprite(state, {
    presentationState,
    previousPresentationState,
    resources,
    isLineCompleted,
    skipTransitionsAndAnimations,
    activePersistentAnimations,
  });

  const dialogueAnimationInstances = createAnimationInstances({
    animationsDef: presentationState.dialogue.ui?.animations,
    resources,
    previousResourceId: previousPresentationState?.dialogue?.ui?.resourceId,
    currentResourceId: presentationState.dialogue.ui?.resourceId,
    previousTargetId: previousPresentationState?.dialogue?.ui?.resourceId
      ? "dialogue-container"
      : undefined,
    currentTargetId: presentationState.dialogue.ui?.resourceId
      ? "dialogue-container"
      : undefined,
    animationPath: "dialogue.ui.animations",
    idPrefix: "dialogue-ui",
  });

  // Handle dialogue UI animations
  if (
    shouldEmitAnimationSelection({
      animationInstances: dialogueAnimationInstances,
      isLineCompleted,
      skipTransitionsAndAnimations,
      activePersistentAnimations,
    })
  ) {
    animations.push(...dialogueAnimationInstances);
  }

  return state;
};

/**
 *
 * @param {Object} params
 */
export const addChoices = (
  state,
  {
    presentationState,
    previousPresentationState,
    resources,
    screen,
    isLineCompleted,
    skipTransitionsAndAnimations,
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    activePersistentAnimations,
    saveSlots = [],
    layoutInstanceState,
  },
) => {
  const { elements, animations } = state;
  if (presentationState.choice && resources) {
    // Find the story container
    const storyContainer = getStoryContainer(elements);
    if (!storyContainer) return state;

    const layout = getOwnProperty(
      resources?.layouts,
      presentationState.choice.resourceId,
    );
    if (layout && layout.elements) {
      const wrappedTemplate = { elements: layout.elements };
      const templateData = createLayoutTemplateData({
        variables,
        imageGallery,
        musicRoom,
        sceneReplay,
        runtime,
        saveSlots,
        dialogueState: presentationState.dialogue,
        isLineCompleted,
        autoMode,
        skipMode,
        isChoiceVisible: isChoiceVisible ?? !!presentationState.choice,
        isFormVisible,
        canRollback,
        form,
        characters: resources.characters || {},
        skipTransitionsAndAnimations,
      });
      const result = renderLayoutTemplate(wrappedTemplate, {
        ...templateData,
        choice: {
          items: (presentationState.choice?.items ?? []).map((item) => {
            if (typeof item?.content !== "string") return item;
            return {
              ...item,
              content: renderLayoutTemplate(item.content, templateData),
            };
          }),
        },
      });
      const choiceElements = tagBypassChoice(
        resolveLayoutResourceIds(
          settleTextRevealIfCompleted(
            registerLayoutInstanceElements({
              state,
              elements: result?.elements,
              layoutInstanceState,
              rootId: "choice-container",
            }),
            {
              isLineCompleted,
              skipMode,
              skipTransitionsAndAnimations,
            },
          ),
          resources,
        ),
      );

      if (Array.isArray(choiceElements)) {
        for (const element of choiceElements) {
          storyContainer.children.push(element);
        }
      } else if (choiceElements) {
        storyContainer.children.push(choiceElements);
      }
    }

    const choiceAnimationInstances = createAnimationInstances({
      animationsDef: presentationState.choice.animations,
      resources,
      previousResourceId: previousPresentationState?.choice?.resourceId,
      currentResourceId: presentationState.choice.resourceId,
      previousTargetId: previousPresentationState?.choice?.resourceId
        ? "choice-container"
        : undefined,
      currentTargetId: presentationState.choice.resourceId
        ? "choice-container"
        : undefined,
      animationPath: "choice.animations",
      idPrefix: "choice",
    });

    // Handle choice animations
    if (
      shouldEmitAnimationSelection({
        animationInstances: choiceAnimationInstances,
        isLineCompleted,
        skipTransitionsAndAnimations,
        activePersistentAnimations,
      })
    ) {
      animations.push(...choiceAnimationInstances);
    }
  }
  return state;
};

export const addForm = (
  state,
  {
    presentationState,
    previousPresentationState,
    resources,
    screen,
    isLineCompleted,
    skipTransitionsAndAnimations,
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    activePersistentAnimations,
    saveSlots = [],
    form,
    layoutInstanceState,
  },
) => {
  const { elements, animations } = state;
  if (!form?.resourceId || !resources) {
    return state;
  }

  const storyContainer = getStoryContainer(elements);
  if (!storyContainer) {
    return state;
  }

  const layout = getOwnProperty(resources?.layouts, form.resourceId);
  if (!layout) {
    console.warn(`Form layout not found: ${form.resourceId}`);
    return state;
  }

  const formContainer = {
    id: "form-container",
    type: "container",
    x: 0,
    y: 0,
    children: layout.elements || [],
  };

  const templateData = {
    ...createLayoutTemplateData({
      variables,
      imageGallery,
      musicRoom,
      sceneReplay,
      runtime,
      saveSlots,
      dialogueState: presentationState.dialogue,
      isLineCompleted,
      autoMode,
      skipMode,
      isChoiceVisible,
      isFormVisible,
      canRollback,
      characters: resources.characters || {},
      skipTransitionsAndAnimations,
      form,
    }),
    form,
  };

  const processedForm = renderLayoutTemplate(formContainer, templateData);
  const formElements = tagFormInteractionSource(
    resolveLayoutResourceIds(
      settleTextRevealIfCompleted(enrichFormElements(processedForm, form), {
        isLineCompleted,
        skipMode,
        skipTransitionsAndAnimations,
      }),
      resources,
    ),
    form,
  );
  if (formElements?.children) {
    formElements.children = registerLayoutInstanceElements({
      state,
      elements: formElements.children,
      layoutInstanceState,
      rootId: formElements.id,
    });
  }

  if (formElements) {
    storyContainer.children.push(formElements);
  }

  const formAnimationInstances = createAnimationInstances({
    animationsDef: form.animations,
    resources,
    previousResourceId: previousPresentationState?.form?.resourceId,
    currentResourceId: form.resourceId,
    previousTargetId: previousPresentationState?.form?.resourceId
      ? "form-container"
      : undefined,
    currentTargetId: form.resourceId ? "form-container" : undefined,
    animationPath: "form.animations",
    idPrefix: "form",
  });

  if (
    shouldEmitAnimationSelection({
      animationInstances: formAnimationInstances,
      isLineCompleted,
      skipTransitionsAndAnimations,
      activePersistentAnimations,
    })
  ) {
    animations.push(...formAnimationInstances);
  }

  return state;
};

export const addControl = (
  state,
  {
    presentationState,
    resources = {},
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    isLineCompleted,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    saveSlots = [],
    skipTransitionsAndAnimations,
    layoutInstanceState,
  },
) => {
  if (!presentationState.control?.resourceId) {
    return state;
  }

  const control = getOwnProperty(
    resources.controls,
    presentationState.control.resourceId,
  );
  if (!control) {
    return state;
  }

  const keyboardMapping = toRenderStateKeyboard(
    control.keyboard,
    control.keyup,
  );
  if (keyboardMapping && Object.keys(keyboardMapping).length > 0) {
    state.global.keyboard = keyboardMapping;
  }

  if (!Array.isArray(control.elements) || control.elements.length === 0) {
    return state;
  }

  const storyContainer = getStoryContainer(state.elements);
  if (!storyContainer) {
    return state;
  }

  const controlContainer = {
    id: `control-${presentationState.control.resourceId}`,
    type: "container",
    x: 0,
    y: 0,
    children: control.elements,
  };

  storyContainer.children.push(
    renderTemplatedLayoutContainer({
      state,
      container: controlContainer,
      resources,
      templateData: createLayoutTemplateData({
        variables,
        imageGallery,
        musicRoom,
        sceneReplay,
        runtime,
        saveSlots,
        dialogueState: presentationState.dialogue,
        isLineCompleted,
        autoMode,
        skipMode,
        isChoiceVisible,
        isFormVisible,
        canRollback,
        form,
        characters: resources.characters || {},
        skipTransitionsAndAnimations,
      }),
      layoutInstanceState,
      isLineCompleted,
      skipMode,
      skipTransitionsAndAnimations,
    }),
  );

  return state;
};

export const createBgmChannelNode = ({
  presentationState,
  previousBgmRender,
  resources = {},
  runtime,
  variables,
  musicRoomPlayer,
  skipTransitionsAndAnimations = false,
}) => {
  if (presentationState?.bgm && resources) {
    const bgm = presentationState.bgm;
    const usesLegacySound = !Array.isArray(bgm.sounds);
    const sounds = getBgmSounds(bgm);
    const loopsChannel = !usesLegacySound && bgm.loop === true;
    const children = [];

    if (!usesLegacySound) {
      assertUniqueAudioIds(sounds, "BGM sound");
    }

    if (loopsChannel) {
      const loopingSound = sounds.find((sound) => sound.loop === true);
      if (loopingSound) {
        throw new Error(
          `BGM sound "${loopingSound.id}" cannot loop inside a looping BGM channel.`,
        );
      }
    }

    const soundRenderIds = resolveBgmSoundRenderIds({
      bgm,
      resources,
      previousBgmRender,
    });
    sounds.forEach((sound) => {
      const audioResource = getOwnProperty(resources.sounds, sound.resourceId);
      if (!audioResource) return;

      const renderSound = loopsChannel
        ? { ...sound, loop: sound.loop ?? false }
        : sound;

      children.push(
        createSoundNode({
          id: soundRenderIds.get(sound.id),
          sound: renderSound,
          resource: audioResource,
          projectResources: resources,
          soundPath: `bgm.sounds[${JSON.stringify(sound.id)}]`,
          defaultLoop: loopsChannel ? false : true,
          skipTransitionsAndAnimations,
          applyMix: (node) =>
            applyBgmSoundMix({
              node,
              bgm,
              sound: renderSound,
              resource: audioResource,
            }),
        }),
      );
    });

    if (children.length === 0) return null;

    const resolvedRuntime = createLayoutTemplateData({
      variables,
      runtime,
    }).runtime;

    return createChannelNode({
      id: BGM_CHANNEL_ID,
      volume: getRuntimeAudioVolume(resolvedRuntime, "musicVolume"),
      muted: false,
      pan: 0,
      loop: usesLegacySound ? undefined : bgm.loop,
      playback: musicRoomPlayer?.bgmPlayback,
      interruption: bgm.interruption,
      children,
      runtime: resolvedRuntime,
    });
  }

  return null;
};

export const addBgm = (state, params) => {
  const storyContainer = getStoryContainer(state.elements);
  if (!storyContainer) return state;

  const channel = createBgmChannelNode(params);
  if (channel) state.audio.push(channel);
  return state;
};

export const addAudioEffects = (
  state,
  { activeAudioEffects, skipTransitionsAndAnimations },
) => {
  if (activeAudioEffects?.length > 0 && !skipTransitionsAndAnimations) {
    state.audioEffects = structuredClone(activeAudioEffects);
  }
  return state;
};

export const addMusicRoom = (
  state,
  { resources = {}, runtime, variables, musicRoomPlayer },
) => {
  const musicRoom = resources.musicRoom;
  if (!musicRoom || !musicRoomPlayer?.trackId || !musicRoomPlayer.playback) {
    return state;
  }

  const track = musicRoom.tracks.find(
    (item) => item.id === musicRoomPlayer.trackId,
  );
  const soundResource = track
    ? getOwnProperty(resources.sounds, track.soundId)
    : undefined;
  if (!track || !soundResource) {
    return state;
  }

  const resolvedRuntime = createLayoutTemplateData({
    variables,
    runtime,
  }).runtime;
  const sound = createSoundNode({
    id: MUSIC_ROOM_SOUND_ID,
    sound: {
      loop: false,
      startDelayMs: 0,
      playback: musicRoomPlayer.playback,
    },
    resource: soundResource,
    projectResources: resources,
    soundPath: "musicRoom.sound",
  });

  state.audio.push(
    createChannelNode({
      id: MUSIC_ROOM_CHANNEL_ID,
      volume: getEffectiveChannelVolume(
        resolvedRuntime,
        "musicVolume",
        DEFAULT_AUTHORED_AUDIO_VOLUME,
      ),
      children: [sound],
      runtime: resolvedRuntime,
    }),
  );
  return state;
};

export const addSfx = (
  state,
  { presentationState, resources, runtime, skipTransitionsAndAnimations },
) => {
  const { audio: audioElements } = state;

  if (presentationState.sfx && resources) {
    const sfx = presentationState.sfx;
    const canonicalChannels = Array.isArray(sfx.channels) ? sfx.channels : [];
    const channels = canonicalChannels.map((channel) => ({
      channel,
      usesLegacyChannel: false,
    }));

    assertUniqueAudioIds(canonicalChannels, "SFX channel");

    if (Array.isArray(sfx.items)) {
      channels.push({
        channel: {
          id: DEFAULT_SFX_CHANNEL_ID,
          sounds: sfx.items,
        },
        usesLegacyChannel: true,
      });
    }

    channels.forEach(({ channel, usesLegacyChannel }) => {
      const loopsChannel = !usesLegacyChannel && channel.loop === true;
      const children = [];

      if (!usesLegacyChannel) {
        assertUniqueAudioIds(
          channel.sounds,
          "SFX sound",
          `SFX channel "${channel.id}"`,
        );
      }

      if (loopsChannel) {
        const loopingSound = channel.sounds.find(
          (sound) => sound.loop === true,
        );
        if (loopingSound) {
          throw new Error(
            `SFX sound "${loopingSound.id}" cannot loop inside looping SFX channel "${channel.id}".`,
          );
        }
      }

      channel.sounds.forEach((sound, soundIndex) => {
        const audioResource = getOwnProperty(
          resources.sounds,
          sound.resourceId,
        );
        if (!audioResource) return;

        const renderSound = loopsChannel
          ? { ...sound, loop: sound.loop ?? false }
          : sound;

        children.push(
          createSoundNode({
            id: usesLegacyChannel
              ? createAudioRenderId("sfx", "default", soundIndex, sound.id)
              : createAudioRenderId("sfx", channel.id, sound.id),
            sound: renderSound,
            resource: audioResource,
            projectResources: resources,
            soundPath: `sfx.channels[${JSON.stringify(channel.id)}].sounds[${JSON.stringify(sound.id)}]`,
            defaultLoop: loopsChannel ? false : undefined,
            skipTransitionsAndAnimations,
          }),
        );
      });

      if (children.length === 0) return;

      audioElements.push(
        createChannelNode({
          id: createAudioRenderId("channel", "sfx", channel.id),
          volume: getEffectiveChannelVolume(
            runtime,
            "soundVolume",
            channel.volume ?? DEFAULT_AUTHORED_AUDIO_VOLUME,
          ),
          muted: channel.muted,
          pan: channel.pan,
          loop: usesLegacyChannel ? undefined : channel.loop,
          interruption: usesLegacyChannel ? undefined : channel.interruption,
          children,
          runtime,
        }),
      );
    });
  }

  return state;
};

const resolveVoiceResource = (resources, currentSceneId, resourceId) => {
  if (!currentSceneId || !resourceId) {
    return undefined;
  }

  return getOwnProperty(
    getOwnProperty(resources?.voices, currentSceneId),
    resourceId,
  );
};

export const addVoice = (
  state,
  {
    presentationState,
    resources,
    currentSceneId,
    runtime,
    variables,
    skipTransitionsAndAnimations,
  },
) => {
  const { audio } = state;

  if (!presentationState?.voice) {
    return state;
  }

  const voice = presentationState.voice;
  const usesLegacySound = !Array.isArray(voice.sounds);
  const sounds = usesLegacySound
    ? voice.resourceId
      ? [
          {
            id: "default",
            resourceId: voice.resourceId,
            loop: voice.loop ?? false,
            volume: DEFAULT_AUTHORED_AUDIO_VOLUME,
            startDelayMs: voice.startDelayMs ?? 0,
          },
        ]
      : []
    : voice.sounds;
  const loopsChannel = !usesLegacySound && voice.loop === true;
  const children = [];

  if (!usesLegacySound) {
    assertUniqueAudioIds(sounds, "Voice sound");
  }

  if (loopsChannel) {
    const loopingSound = sounds.find((sound) => sound.loop === true);
    if (loopingSound) {
      throw new Error(
        `Voice sound "${loopingSound.id}" cannot loop inside a looping Voice channel.`,
      );
    }
  }

  sounds.forEach((sound) => {
    const voiceResource = resolveVoiceResource(
      resources,
      currentSceneId,
      sound.resourceId,
    );
    if (!voiceResource) return;

    const renderSound = loopsChannel
      ? { ...sound, loop: sound.loop ?? false }
      : sound;

    children.push(
      createSoundNode({
        id: createAudioRenderId(
          "voice",
          currentSceneId,
          usesLegacySound ? "default" : sound.id,
        ),
        sound: renderSound,
        resource: voiceResource,
        projectResources: resources,
        soundPath: `voice.sounds[${JSON.stringify(sound.id)}]`,
        defaultLoop: loopsChannel ? false : undefined,
        skipTransitionsAndAnimations,
      }),
    );
  });

  if (children.length === 0) return state;

  const resolvedRuntime = createLayoutTemplateData({
    variables,
    runtime,
  }).runtime;

  audio.push(
    createChannelNode({
      id: VOICE_CHANNEL_ID,
      volume: usesLegacySound
        ? (voice.volume ??
          getRuntimeAudioVolume(resolvedRuntime, "soundVolume"))
        : getEffectiveChannelVolume(
            resolvedRuntime,
            "soundVolume",
            voice.volume ?? DEFAULT_AUTHORED_AUDIO_VOLUME,
          ),
      muted: voice.muted,
      pan: voice.pan,
      loop: usesLegacySound ? undefined : voice.loop,
      interruption: voice.interruption,
      children,
      runtime: resolvedRuntime,
    }),
  );

  return state;
};

/**
 * Adds layout elements from presentation to state
 * @param {Object} params
 */
export const addLayout = (
  state,
  {
    presentationState,
    previousPresentationState,
    resources = {},
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    saveSlots = [],
    isLineCompleted,
    skipTransitionsAndAnimations,
    activePersistentAnimations,
    layoutInstanceState,
  },
) => {
  const { elements, animations } = state;
  if (presentationState.layout) {
    // Find the story container
    const storyContainer = getStoryContainer(elements);
    if (!storyContainer) return state;

    const layout = getOwnProperty(
      resources.layouts,
      presentationState.layout.resourceId,
    );

    if (!layout) {
      return state;
    }

    const layoutContainer = {
      id: `layout-${presentationState.layout.resourceId}`,
      type: "container",
      x: 0,
      y: 0,
      children: layout.elements || [],
    };

    storyContainer.children.push(
      renderTemplatedLayoutContainer({
        state,
        container: layoutContainer,
        resources,
        templateData: createLayoutTemplateData({
          variables,
          imageGallery,
          musicRoom,
          sceneReplay,
          runtime,
          saveSlots,
          dialogueState: presentationState.dialogue,
          isLineCompleted,
          autoMode,
          skipMode,
          isChoiceVisible,
          isFormVisible,
          canRollback,
          form,
          characters: resources.characters || {},
          skipTransitionsAndAnimations,
        }),
        layoutInstanceState,
        isLineCompleted,
        skipMode,
        skipTransitionsAndAnimations,
      }),
    );
  }

  const previousResourceId = previousPresentationState?.layout?.resourceId;
  const currentResourceId = presentationState.layout?.resourceId;
  const layoutAnimationInstances = createAnimationInstances({
    animationsDef: presentationState.layout?.animations,
    resources,
    previousResourceId,
    currentResourceId,
    previousTargetId: previousResourceId
      ? `layout-${previousResourceId}`
      : undefined,
    currentTargetId: currentResourceId
      ? `layout-${currentResourceId}`
      : undefined,
    animationPath: "layout.animations",
    idPrefix: "layout",
  });

  // Handle layout animations
  if (
    shouldEmitAnimationSelection({
      animationInstances: layoutAnimationInstances,
      isLineCompleted,
      skipTransitionsAndAnimations,
      activePersistentAnimations,
    })
  ) {
    animations.push(...layoutAnimationInstances);
  }

  return state;
};

export const addScreenTransition = (
  state,
  {
    currentLineActions,
    previousPresentationState,
    resources = {},
    isLineCompleted,
    skipTransitionsAndAnimations,
    activePersistentAnimations,
  },
) => {
  const { animations } = state;
  const screenAnimations = currentLineActions?.screen?.animations;

  if (!screenAnimations) {
    return state;
  }

  const hasPreviousStoryRender =
    previousPresentationState !== null &&
    previousPresentationState !== undefined;
  const screenAnimationInstances = createAnimationInstances({
    animationsDef: screenAnimations,
    resources,
    previousResourceId: hasPreviousStoryRender ? "story" : undefined,
    currentResourceId: "story",
    previousTargetId: hasPreviousStoryRender ? "story" : undefined,
    currentTargetId: "story",
    animationPath: "screen.animations",
    idPrefix: "screen",
  });

  if (
    shouldEmitAnimationSelection({
      animationInstances: screenAnimationInstances,
      isLineCompleted,
      skipTransitionsAndAnimations,
      activePersistentAnimations,
    })
  ) {
    animations.push(...screenAnimationInstances);
  }

  return state;
};

export const addScreenAppearance = (state, { presentationState }) => {
  const storyContainer = getStoryContainer(state.elements);

  if (!storyContainer || !presentationState?.screen) {
    return state;
  }

  Object.assign(storyContainer, getScreenAppearance(presentationState.screen));

  return state;
};

export const addOverlayStack = (
  state,
  {
    presentationState,
    resources = {},
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    overlayStack = [],
    dialogueHistory = [],
    saveSlots = [],
    screen,
    isLineCompleted,
    skipTransitionsAndAnimations,
    layoutInstanceState,
  },
) => {
  const { elements } = state;
  if (overlayStack && overlayStack.length > 0) {
    // Add each overlay from the stack above the base presentation.
    overlayStack.forEach((overlay, index) => {
      const layout = getOwnProperty(resources.layouts, overlay.resourceId);

      if (!layout) {
        console.warn(`Overlay layout not found: ${overlay.resourceId}`);
        return;
      }

      // Create a container for this overlay
      const overlayContainer = {
        id: `overlayStack-${index}`,
        type: "container",
        x: 0,
        y: 0,
        children: [
          createFullscreenClickBlocker({
            id: `overlayStack-${index}-blocker`,
            screen,
          }),
          ...(layout.elements || []),
        ],
      };

      const historyDialogueWithNames = createHistoryDialogueTemplateData(
        dialogueHistory,
        resources.characters,
        variables,
      );

      const templateData = createLayoutTemplateData({
        variables,
        imageGallery,
        musicRoom,
        sceneReplay,
        runtime,
        saveSlots,
        dialogueState: presentationState?.dialogue,
        isLineCompleted,
        autoMode,
        skipMode,
        isChoiceVisible,
        isFormVisible,
        canRollback,
        form,
        historyDialogue: historyDialogueWithNames,
        characters: resources.characters || {},
        skipTransitionsAndAnimations,
      });

      const processedOverlay = renderLayoutTemplate(
        overlayContainer,
        templateData,
      );

      const [blocker, ...layoutChildren] = processedOverlay.children || [];
      const namespacedLayoutChildren = registerLayoutInstanceElements({
        state,
        elements: layoutChildren,
        layoutInstanceState,
        rootId: overlayContainer.id,
      });
      const resolvedOverlay = resolveLayoutResourceIds(
        settleTextRevealIfCompleted(
          {
            ...processedOverlay,
            children: namespacedLayoutChildren,
          },
          {
            isLineCompleted,
            skipMode,
            skipTransitionsAndAnimations,
          },
        ),
        resources,
      );

      elements.push({
        ...resolvedOverlay,
        children: blocker
          ? [blocker, ...(resolvedOverlay.children || [])]
          : resolvedOverlay.children,
      });
    });
  }
  return state;
};

export const addConfirmDialog = (
  state,
  {
    presentationState,
    resources = {},
    variables,
    imageGallery,
    musicRoom,
    sceneReplay,
    runtime,
    saveSlots = [],
    autoMode,
    skipMode,
    isChoiceVisible,
    isFormVisible,
    canRollback,
    form,
    confirmDialog,
    dialogueHistory = [],
    screen,
    isLineCompleted,
    skipTransitionsAndAnimations,
    layoutInstanceState,
  },
) => {
  const { elements } = state;

  if (!confirmDialog?.resourceId) {
    return state;
  }

  const layout = getOwnProperty(resources.layouts, confirmDialog.resourceId);
  if (!layout) {
    console.warn(`ConfirmDialog layout not found: ${confirmDialog.resourceId}`);
    return state;
  }

  const confirmDialogContainer = {
    id: "confirmDialog",
    type: "container",
    x: 0,
    y: 0,
    children: [
      createFullscreenClickBlocker({
        id: "confirmDialog-blocker",
        screen,
      }),
      ...(layout.elements || []),
    ],
  };

  const historyDialogueWithNames = createHistoryDialogueTemplateData(
    dialogueHistory,
    resources.characters,
    variables,
  );

  const processedConfirmDialog = renderLayoutTemplate(
    confirmDialogContainer,
    createLayoutTemplateData({
      variables,
      imageGallery,
      musicRoom,
      sceneReplay,
      runtime,
      saveSlots,
      dialogueState: presentationState?.dialogue,
      isLineCompleted,
      autoMode,
      skipMode,
      isChoiceVisible,
      isFormVisible,
      canRollback,
      form,
      confirmDialog,
      historyDialogue: historyDialogueWithNames,
      characters: resources.characters || {},
      skipTransitionsAndAnimations,
    }),
  );

  const [blocker, ...layoutChildren] = processedConfirmDialog.children || [];
  const namespacedLayoutChildren = registerLayoutInstanceElements({
    state,
    elements: layoutChildren,
    layoutInstanceState,
    rootId: confirmDialogContainer.id,
  });
  const resolvedConfirmDialog = resolveLayoutResourceIds(
    settleTextRevealIfCompleted(
      {
        ...processedConfirmDialog,
        children: namespacedLayoutChildren,
      },
      {
        isLineCompleted,
        skipMode,
        skipTransitionsAndAnimations,
      },
    ),
    resources,
  );

  elements.push({
    ...resolvedConfirmDialog,
    children: blocker
      ? [blocker, ...(resolvedConfirmDialog.children || [])]
      : resolvedConfirmDialog.children,
  });

  return state;
};

const addVisualsForLayer = (layer) => (state, params) =>
  addVisuals(state, { ...params, visualLayer: layer });

const addVisualsBehindBackground = addVisualsForLayer(
  VISUAL_LAYER.BEHIND_BACKGROUND,
);
const addVisualsBehindCharacter = addVisualsForLayer(
  VISUAL_LAYER.BEHIND_CHARACTER,
);
const addVisualsBehindDialogue = addVisualsForLayer(
  VISUAL_LAYER.BEHIND_DIALOGUE,
);
const addVisualsBehindChoice = addVisualsForLayer(VISUAL_LAYER.BEHIND_CHOICE);
const addVisualsForeground = addVisualsForLayer(VISUAL_LAYER.FOREGROUND);

export const constructRenderState = (params) => {
  const actions = [
    addControl,
    addVisualsBehindBackground,
    addBackgroundOrCg,
    addVisualsBehindCharacter,
    addCharacters,
    addVisualsBehindDialogue,
    addDialogue,
    addVisualsBehindChoice,
    addChoices,
    addForm,
    addLayout,
    addVisualsForeground,
    addScreenAppearance,
    addScreenTransition,
    addBgm,
    addMusicRoom,
    addSfx,
    addVoice,
    addAudioEffects,
    addOverlayStack,
    addConfirmDialog,
  ];

  const executeActions = createSequentialActionsExecutor(
    createInitialState,
    actions,
  );

  const layoutInstanceState = {
    usedIds: new Set(),
    claimedNamespaces: new Set(),
  };
  const paramsWithLayoutInstanceState = Array.isArray(params)
    ? params.map((item) => ({ ...item, layoutInstanceState }))
    : { ...params, layoutInstanceState };

  return executeActions(paramsWithLayoutInstanceState);
};
