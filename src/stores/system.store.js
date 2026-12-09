import { current, isDraft, original } from "immer";
import {
  createStore,
  evaluateRouteCondition,
  filterStoredVariables,
  getDefaultVariablesFromProjectData,
  isVariableValueCompatible,
  isComputedVariableConfig,
  selectVariablesWithComputedValues,
  validateComputedVariableConfigs,
  validateImageGalleryConfig,
  validateMusicRoomConfig,
  validateSceneReplayConfig,
  validateVariableScope,
  validateVariableOperation,
  validateVariableOperationValue,
  applyVariableOperation,
  diffPresentationState,
  getOwnProperty,
  normalizePersistentPresentationState,
  processActionTemplates,
  resolveCharacterDisplayName,
} from "../util.js";
import { validateRandomResult } from "../random.js";
import {
  assertUnambiguousNavigationActions,
  orderActionEntries,
} from "../actionExecutionOrder.js";
import { constructPresentationState } from "./constructPresentationState.js";
import { selectSectionPresentation } from "./presentationStateCache.js";
import { findSectionLineIndex } from "./sectionLineIndex.js";
import { constructRenderState } from "./constructRenderState.js";
import { estimateAutoForwardDelay } from "../autoForwardTiming.js";
import { interpolateDialogueText } from "../dialogueText.js";
import {
  CONTEXT_RUNTIME_DEFAULTS,
  CONTEXT_RUNTIME_FIELDS,
  PERSISTED_GLOBAL_RUNTIME_FIELDS,
  normalizeRuntimeValue,
  pickPersistedGlobalRuntime,
  resolveProjectRuntimeDefaults,
  selectRuntimeFromState,
  selectRuntimeValueFromState,
} from "../runtimeFields.js";

const DEFAULT_NEXT_LINE_CONFIG = {
  manual: {
    enabled: true,
    requireLineCompleted: false,
  },
  auto: {
    enabled: false,
  },
  applyMode: "persistent",
};

const CURRENT_SAVE_FORMAT_VERSION = 1;
const DEFAULT_SAVE_SLOT_PAGE_SIZE = 6;
const RANDOM_OUTCOME_VERSION = 1;
const RANDOM_VARIABLE_OPERATION = "random";
const CHOICE_INTERACTION_SOURCE = "choice";
const FORM_INTERACTION_SOURCE = "form";

const createDefaultNextLineConfig = () => ({
  manual: { ...DEFAULT_NEXT_LINE_CONFIG.manual },
  auto: { ...DEFAULT_NEXT_LINE_CONFIG.auto },
  applyMode: DEFAULT_NEXT_LINE_CONFIG.applyMode,
});

const createDefaultImageGalleryNavigation = () => ({
  groupId: null,
  variantId: null,
  pageIndex: 0,
});

const MUSIC_ROOM_SOUND_ID = "music-room:player";
const MUSIC_ROOM_ERROR_CODES = new Set([
  "asset-unavailable",
  "decode-failed",
  "invalid-segment",
  "invalid-position",
  "playback-failed",
]);
const createDefaultMusicRoomPlayer = ({
  bgmPlayback = { commandId: 0, operation: "resume" },
} = {}) => ({
  trackId: null,
  pageIndex: 0,
  status: "stopped",
  readiness: "idle",
  positionMs: 0,
  durationMs: null,
  playback: null,
  seekFallback: null,
  bgmPlayback,
});

const EMPTY_IMAGE_GALLERY_ACTION_KEYS = new Set();
const SHOW_IMAGE_GALLERY_VARIANT_KEYS = new Set(["groupId", "variantId"]);
const MOVE_TO_IMAGE_GALLERY_PAGE_KEYS = new Set(["pageIndex"]);
const EMPTY_MUSIC_ROOM_ACTION_KEYS = new Set();
const PLAY_MUSIC_ROOM_TRACK_KEYS = new Set(["trackId"]);
const SEEK_MUSIC_ROOM_KEYS = new Set(["positionMs"]);
const MOVE_TO_MUSIC_ROOM_PAGE_KEYS = new Set(["pageIndex"]);
const EMPTY_SCENE_REPLAY_ACTION_KEYS = new Set();
const START_SCENE_REPLAY_KEYS = new Set(["sceneId"]);
const MOVE_TO_SCENE_REPLAY_PAGE_KEYS = new Set(["pageIndex"]);

const createDefaultSceneReplayNavigation = () => ({
  pageIndex: 0,
});

const resetNextLineConfigIfSingleLine = (state) => {
  const applyMode = state.global.nextLineConfig?.applyMode ?? "persistent";
  if (applyMode !== "singleLine") {
    return;
  }

  const wasAutoEnabled = state.global.nextLineConfig?.auto?.enabled === true;

  state.global.nextLineConfig = {
    ...createDefaultNextLineConfig(),
  };

  // Ensure stale timers cannot fire after single-line config is consumed.
  if (wasAutoEnabled) {
    state.global.pendingEffects.push({
      name: "clearNextLineConfigTimer",
    });
  }
};

const disableNextLineConfigAuto = (state) => {
  if (!state.global.nextLineConfig.auto?.enabled) {
    return;
  }

  state.global.nextLineConfig.auto.enabled = false;
  state.global.pendingEffects.push({
    name: "clearNextLineConfigTimer",
  });
};

// Auto mode and skip mode advance on the reader's behalf, so they follow the
// same rule as a click: neither moves past a line whose config turns manual
// advance off. Both modes stay on and continue once that line advances through
// its own timer or actions.
const isReaderAdvanceAllowed = (state) =>
  state.global.nextLineConfig?.manual?.enabled !== false;

// Rollback suppresses a restored line's authored timer so the reader can read
// the line again. Pass playbackOwnership only from actions that stay on the
// current line: until the action commits, it still describes the line being
// left.
const isAuthoredTimerSuppressed = (state, playbackOwnership) => {
  const suppression = playbackOwnership?.rollbackAuthoredSuppression;
  if (!suppression) {
    return false;
  }
  return (
    suppression.lineEntryId === playbackOwnership.lineEntryId &&
    suppression.configKey === getNormalizedAuthoredConfigKey(state)
  );
};

const doesAuthoredTimerOwnLine = (state, playbackOwnership) =>
  state.global.nextLineConfig?.auto?.enabled === true &&
  !isAuthoredTimerSuppressed(state, playbackOwnership);

// A line with its own authored auto-advance keeps that timing while auto mode
// is on. Auto mode waits for the authored timer instead of racing it with the
// shorter reading-time delay.
const doesAutoModeTimeCurrentLine = (state, playbackOwnership) =>
  isReaderAdvanceAllowed(state) &&
  !doesAuthoredTimerOwnLine(state, playbackOwnership);

const cloneStateValue = (value) => {
  const source = isDraft(value) ? current(value) : value;
  return structuredClone(source);
};

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const nextAudioCommandId = (state) => {
  const currentCommandId = state.global.audioCommandId;
  if (!Number.isSafeInteger(currentCommandId) || currentCommandId < 0) {
    throw new Error("Internal audio command counter is invalid");
  }
  if (currentCommandId === Number.MAX_SAFE_INTEGER) {
    throw new Error("Audio command counter is exhausted");
  }
  state.global.audioCommandId = currentCommandId + 1;
  return state.global.audioCommandId;
};

const nextSceneReplayEntryId = (state) => {
  const currentEntryId = state.global.sceneReplayEntryId;
  if (!Number.isSafeInteger(currentEntryId) || currentEntryId < 0) {
    throw new Error("Internal scene replay entry counter is invalid");
  }
  if (currentEntryId === Number.MAX_SAFE_INTEGER) {
    throw new Error("Scene replay entry counter is exhausted");
  }
  state.global.sceneReplayEntryId = currentEntryId + 1;
  return state.global.sceneReplayEntryId;
};

const createMusicRoomPlaybackCommand = (state, operation, positionMs) => ({
  commandId: nextAudioCommandId(state),
  operation,
  ...(positionMs === undefined ? {} : { positionMs }),
});

const resetMusicRoomPlayer = (state) => {
  if (
    !Object.prototype.hasOwnProperty.call(state.global ?? {}, "musicRoomPlayer")
  ) {
    return;
  }
  const player = state.global.musicRoomPlayer;
  let bgmPlayback = player.bgmPlayback;
  if (player.trackId !== null) {
    bgmPlayback = {
      commandId: nextAudioCommandId(state),
      operation: "resume",
    };
  }
  state.global.musicRoomPlayer = createDefaultMusicRoomPlayer({
    bgmPlayback,
  });
};

const getAchievementForAction = (state, resourceId) => {
  if (typeof resourceId !== "string" || resourceId.length === 0) {
    throw new Error("Achievement action requires a non-empty resourceId");
  }

  const achievement = getOwnProperty(
    state.projectData.resources?.achievements,
    resourceId,
  );
  if (!achievement) {
    throw new Error(`Achievement resource "${resourceId}" not found`);
  }

  if (achievement.type !== "boolean" && achievement.type !== "number") {
    throw new Error(
      `Achievement resource "${resourceId}" has invalid type "${achievement.type}"`,
    );
  }

  return achievement;
};

const assertValidSlotId = (slotId, actionName) => {
  if (slotId === undefined || slotId === null || slotId === "") {
    throw new Error(`${actionName} requires slotId`);
  }

  const isValidString = typeof slotId === "string" && slotId.length > 0;
  const isValidNumber = typeof slotId === "number" && Number.isFinite(slotId);
  if (!isValidString && !isValidNumber) {
    throw new Error(
      `${actionName} requires a non-empty string or finite number slotId`,
    );
  }
};

const toSlotStorageKey = (slotId) => String(slotId);

const createDefaultViewedRegistry = () => ({
  sections: [],
  resources: [],
});

const createDefaultReplayRegistry = () => ({
  sceneIds: [],
});

const ensureViewedRegistryShape = (registry) => {
  if (!isRecord(registry)) {
    return createDefaultViewedRegistry();
  }

  if (!Array.isArray(registry.sections)) {
    registry.sections = [];
  }
  if (!Array.isArray(registry.resources)) {
    registry.resources = [];
  }

  return registry;
};

const ensureReplayRegistryShape = (registry) => {
  if (!isRecord(registry)) {
    return createDefaultReplayRegistry();
  }
  if (!Array.isArray(registry.sceneIds)) {
    registry.sceneIds = [];
  }
  return registry;
};

const buildDialogueHistoryText = (content) => {
  if (!Array.isArray(content)) {
    return "";
  }

  return content.map((item) => item?.text ?? "").join("");
};

const createDialogueHistoryEntry = ({
  sectionId,
  lineId,
  content,
  dialogueState,
  characterName,
}) => ({
  sectionId,
  lineId,
  content,
  text: buildDialogueHistoryText(content),
  characterId: dialogueState.characterId,
  character: {
    ...(dialogueState.character || {}),
    name: characterName,
  },
  characterName,
});

const createDefaultDialogueHistoryState = (checkpointCount = 0) => ({
  entries: [],
  currentLength: 0,
  checkpointLengths: Array(checkpointCount).fill(0),
});

const isDialogueHistoryPointer = (value) =>
  isRecord(value) &&
  typeof value.sectionId === "string" &&
  value.sectionId.length > 0 &&
  typeof value.lineId === "string" &&
  value.lineId.length > 0;

const getDialogueHistoryState = (context) => {
  if (!isRecord(context?.dialogueHistory)) {
    return null;
  }

  const history = context.dialogueHistory;
  if (
    !Array.isArray(history.entries) ||
    !Number.isInteger(history.currentLength) ||
    !Array.isArray(history.checkpointLengths)
  ) {
    return null;
  }
  return history;
};

const ensureDialogueHistoryState = (context) => {
  if (!isRecord(context?.dialogueHistory)) {
    context.dialogueHistory = createDefaultDialogueHistoryState(
      context?.rollback?.timeline?.length ?? 0,
    );
    return context.dialogueHistory;
  }

  const history = context.dialogueHistory;
  if (!Array.isArray(history.entries)) {
    history.entries = [];
  }
  if (!Number.isInteger(history.currentLength)) {
    history.currentLength = history.entries.length;
  }
  if (!Array.isArray(history.checkpointLengths)) {
    history.checkpointLengths = Array(
      context?.rollback?.timeline?.length ?? 0,
    ).fill(0);
  }
  history.currentLength = Math.min(
    Math.max(history.currentLength, 0),
    history.entries.length,
  );
  return history;
};

const truncateDialogueHistoryToCursor = (context) => {
  const history = getDialogueHistoryState(context);
  if (!history) {
    return null;
  }
  if (history.currentLength < history.entries.length) {
    history.entries = history.entries.slice(0, history.currentLength);
  }
  return history;
};

const createDefaultBgmState = () => ({
  resourceId: undefined,
});

const normalizeLegacyManualNextLineConfig = (manual) => {
  if (!isRecord(manual)) {
    return manual;
  }

  const normalizedManual = { ...manual };
  if (
    Object.prototype.hasOwnProperty.call(normalizedManual, "requireComplete") &&
    !Object.prototype.hasOwnProperty.call(
      normalizedManual,
      "requireLineCompleted",
    )
  ) {
    normalizedManual.requireLineCompleted = normalizedManual.requireComplete;
  }

  delete normalizedManual.requireComplete;
  return normalizedManual;
};

const findSectionInProjectData = (projectData, sectionId) => {
  const scenes = projectData?.story?.scenes ?? {};

  for (const [sceneId, scene] of Object.entries(scenes)) {
    const section = getOwnProperty(scene?.sections, sectionId);
    if (section) {
      return {
        sceneId,
        section,
      };
    }
  }

  return {
    sceneId: undefined,
    section: undefined,
  };
};

const assertUniqueStoryIds = (projectData) => {
  const scenes = projectData?.story?.scenes ?? {};
  const seenSectionIds = new Map();

  for (const [sceneId, scene] of Object.entries(scenes)) {
    const sections = scene?.sections ?? {};
    for (const sectionId of Object.keys(sections)) {
      const previousSceneId = seenSectionIds.get(sectionId);
      if (previousSceneId !== undefined) {
        throw new Error(
          `Duplicate sectionId "${sectionId}" found in scenes "${previousSceneId}" and "${sceneId}". Section IDs must be globally unique.`,
        );
      }
      seenSectionIds.set(sectionId, sceneId);

      const lines = getOwnProperty(sections, sectionId)?.lines;
      const seenLineIds = new Map();
      if (!Array.isArray(lines)) continue;
      lines.forEach((line, index) => {
        if (typeof line?.id !== "string") return;
        if (seenLineIds.has(line.id)) {
          throw new Error(
            `Duplicate lineId "${line.id}" in scene "${sceneId}", section "${sectionId}": lines[${index}] duplicates lines[${seenLineIds.get(line.id)}]. Line IDs must be unique within a section.`,
          );
        }
        seenLineIds.set(line.id, index);
      });
    }
  }
};

const normalizeStoredSlotId = (slotId) => {
  return slotId;
};

const normalizeSaveSlotFormatVersion = (formatVersion) => {
  if (!Number.isInteger(formatVersion) || formatVersion < 1) {
    throw new Error("Malformed save slot formatVersion.");
  }

  if (formatVersion !== CURRENT_SAVE_FORMAT_VERSION) {
    throw new Error(`Unsupported save slot formatVersion "${formatVersion}".`);
  }

  return formatVersion;
};

const normalizeStoredSaveSlot = (storageKey, saveSlot = {}) => {
  let formatVersion;
  try {
    formatVersion = normalizeSaveSlotFormatVersion(saveSlot.formatVersion);
  } catch (error) {
    throw new Error(
      `Hydrated save slot "${storageKey}" failed validation: ${error.message}`,
    );
  }

  const normalizedSaveSlot = {
    ...saveSlot,
    formatVersion,
    slotId: normalizeStoredSlotId(
      saveSlot.slotId ?? saveSlot.slotKey ?? storageKey,
    ),
    savedAt:
      typeof saveSlot.savedAt === "number" ? saveSlot.savedAt : saveSlot.date,
  };

  delete normalizedSaveSlot.slotKey;
  delete normalizedSaveSlot.date;

  return normalizedSaveSlot;
};

const normalizeStoredSaveSlots = (saveSlots = {}) => {
  return Object.fromEntries(
    Object.entries(saveSlots).map(([storageKey, saveSlot]) => [
      storageKey,
      normalizeStoredSaveSlot(storageKey, saveSlot),
    ]),
  );
};

const sanitizeRollbackUpdateVariablePayload = (payload, projectData) => {
  if (!isRecord(payload) || !Array.isArray(payload.operations)) {
    return null;
  }

  const operations = payload.operations.filter((operation) => {
    if (!isRecord(operation)) {
      return false;
    }
    const { variableId, op, value, roundTo } = operation;
    const variableConfig = getOwnProperty(
      projectData?.resources?.variables,
      variableId,
    );
    if (
      !variableConfig ||
      isComputedVariableConfig(variableConfig) ||
      variableConfig.readonly === true ||
      variableConfig.scope !== "context"
    ) {
      return false;
    }

    try {
      validateVariableOperation(variableConfig.type, op, variableId);
      validateVariableOperationValue(
        variableConfig.type,
        op,
        value,
        variableId,
        {
          roundTo,
        },
      );
      return op !== "set" || isVariableValueCompatible(variableConfig, value);
    } catch {
      return false;
    }
  });

  return operations.length > 0 ? { ...payload, operations } : null;
};

const sanitizePersistedRollbackExecutedActions = (
  executedActions,
  projectData,
) => {
  if (!Array.isArray(executedActions)) {
    return undefined;
  }

  const sanitizedExecutedActions = executedActions.flatMap((action) => {
    if (!isRecord(action) || !shouldPersistRollbackActionType(action.type)) {
      return [];
    }
    if (action.type !== "updateVariable" || projectData === undefined) {
      return [action];
    }

    const payload = sanitizeRollbackUpdateVariablePayload(
      action.payload,
      projectData,
    );
    return payload ? [{ ...action, payload }] : [];
  });

  return sanitizedExecutedActions.length > 0
    ? sanitizedExecutedActions
    : undefined;
};

const selectCanonicalLineActionValue = (projectData, checkpoint, path) => {
  const { section } = findSectionInProjectData(
    projectData,
    checkpoint?.sectionId,
  );
  const line = section?.lines?.find(({ id }) => id === checkpoint?.lineId);
  let currentValue = line?.actions;
  const segments = path.split(".");
  for (const segment of segments) {
    if (Array.isArray(currentValue)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) {
        return undefined;
      }
      const index = Number(segment);
      if (!Object.prototype.hasOwnProperty.call(currentValue, index)) {
        return undefined;
      }
      currentValue = currentValue[index];
      continue;
    }
    if (
      !isRecord(currentValue) ||
      !Object.prototype.hasOwnProperty.call(currentValue, segment)
    ) {
      return undefined;
    }
    currentValue = currentValue[segment];
  }
  return { segments, value: currentValue };
};

const selectCanonicalRandomAction = (projectData, checkpoint, path) => {
  const canonical = selectCanonicalLineActionValue(
    projectData,
    checkpoint,
    path,
  );
  return canonical?.segments.at(-1) === "random" &&
    isRecord(canonical.value?.distribution)
    ? canonical.value
    : undefined;
};

// The path of a recorded updateVariable roll ends in
// "updateVariable.operations.<index>".
const selectCanonicalRandomVariableOperation = (
  projectData,
  checkpoint,
  path,
) => {
  const canonical = selectCanonicalLineActionValue(
    projectData,
    checkpoint,
    path,
  );
  return canonical?.segments.at(-2) === "operations" &&
    canonical.segments.at(-3) === "updateVariable" &&
    canonical.value?.op === RANDOM_VARIABLE_OPERATION
    ? canonical.value
    : undefined;
};

const isSupportedIntegerRandomDistribution = (distribution) => {
  if (
    distribution?.type !== "integer" ||
    !Number.isSafeInteger(distribution.min) ||
    !Number.isSafeInteger(distribution.max)
  ) {
    return false;
  }
  const cardinality = distribution.max - distribution.min + 1;
  return (
    Number.isSafeInteger(cardinality) &&
    cardinality >= 1 &&
    cardinality <= 0x1_0000_0000
  );
};

// The value a recorded roll gives its updateVariable random operation, wrapped
// so that a matching falsy value is told apart from a roll that no longer
// matches the operation or its variable.
const selectRecordedRandomVariableValue = (operation, result, variables) => {
  const { variableId, distribution } = operation ?? {};
  const variableConfig = getOwnProperty(variables, variableId);
  if (
    !isRecord(distribution) ||
    distribution.type !== result.type ||
    !variableConfig ||
    variableConfig.scope !== "context" ||
    variableConfig.readonly === true ||
    isComputedVariableConfig(variableConfig)
  ) {
    return undefined;
  }
  if (result.type === "integer") {
    return variableConfig.type === "number" &&
      isSupportedIntegerRandomDistribution(distribution) &&
      result.value >= distribution.min &&
      result.value <= distribution.max
      ? { value: result.value }
      : undefined;
  }
  const entry = distribution.values?.[result.outcomeIndex];
  return isRecord(entry) &&
    typeof entry.value !== "object" &&
    isVariableValueCompatible(variableConfig, entry.value)
    ? { value: entry.value }
    : undefined;
};

const reconcilePersistedRandomOutcomes = (outcomes, checkpoint, projectData) =>
  outcomes.filter(({ path, type, result }) => {
    const canonicalOperation = selectCanonicalRandomVariableOperation(
      projectData,
      checkpoint,
      path,
    );
    if (canonicalOperation) {
      return (
        selectRecordedRandomVariableValue(
          canonicalOperation,
          result,
          projectData?.resources?.variables,
        ) !== undefined
      );
    }
    const canonicalAction = selectCanonicalRandomAction(
      projectData,
      checkpoint,
      path,
    );
    // A random action has only weighted outcomes. An integer result recorded
    // for one by an older engine no longer matches and is dropped.
    return (
      type === "weighted" &&
      canonicalAction?.distribution?.type === "weighted" &&
      isRecord(
        canonicalAction.distribution.outcomes?.[result.outcomeIndex]?.actions,
      )
    );
  });

const sanitizePersistedRandomOutcomes = (checkpoint, projectData) => {
  if (
    !Object.prototype.hasOwnProperty.call(
      checkpoint ?? {},
      "randomOutcomeVersion",
    )
  ) {
    return undefined;
  }
  if (checkpoint.randomOutcomeVersion !== RANDOM_OUTCOME_VERSION) {
    throw new Error(
      `unsupported rollback random outcome version: ${checkpoint.randomOutcomeVersion}`,
    );
  }
  if (!Array.isArray(checkpoint.randomOutcomes)) {
    throw new Error("versioned rollback random outcomes must be an array");
  }

  const paths = new Set();
  const outcomes = checkpoint.randomOutcomes.map((outcome, index) => {
    const identity = `${outcome?.path}\u0000${outcome?.ordinal}`;
    if (
      !isRecord(outcome) ||
      typeof outcome.path !== "string" ||
      outcome.path.length === 0 ||
      !Number.isSafeInteger(outcome.ordinal) ||
      outcome.ordinal < 0 ||
      paths.has(identity)
    ) {
      throw new Error(`invalid rollback random outcome at index ${index}`);
    }
    paths.add(identity);
    return {
      path: outcome.path,
      ordinal: outcome.ordinal,
      type: outcome.type,
      result: validateRandomResult(
        cloneStateValue(outcome.result),
        outcome.type,
      ),
    };
  });

  return projectData === undefined
    ? outcomes
    : reconcilePersistedRandomOutcomes(outcomes, checkpoint, projectData);
};

const sanitizePersistedRollback = (rollback, projectData) => {
  if (!isRecord(rollback) || !Array.isArray(rollback.timeline)) {
    return;
  }

  rollback.timeline.forEach((checkpoint) => {
    if (!isRecord(checkpoint)) {
      return;
    }

    if (typeof checkpoint.returnable !== "boolean") {
      delete checkpoint.returnable;
    }

    const sanitizedExecutedActions = sanitizePersistedRollbackExecutedActions(
      checkpoint.executedActions,
      projectData,
    );

    if (sanitizedExecutedActions) {
      checkpoint.executedActions = sanitizedExecutedActions;
    } else {
      delete checkpoint.executedActions;
    }

    const sanitizedRandomOutcomes = sanitizePersistedRandomOutcomes(
      checkpoint,
      projectData,
    );
    if (sanitizedRandomOutcomes) {
      checkpoint.randomOutcomeVersion = RANDOM_OUTCOME_VERSION;
      checkpoint.randomOutcomes = sanitizedRandomOutcomes;
    } else {
      delete checkpoint.randomOutcomeVersion;
      delete checkpoint.randomOutcomes;
    }
  });
};

const reconcileStoredSaveSlotRollbacks = (saveSlots, projectData) => {
  const reconciledSaveSlots = saveSlots ?? {};
  Object.values(reconciledSaveSlots).forEach((saveSlot) => {
    const contexts = saveSlot?.state?.contexts;
    if (!Array.isArray(contexts)) {
      return;
    }
    contexts.forEach((context) => {
      const timeline = context?.rollback?.timeline;
      if (!Array.isArray(timeline)) {
        return;
      }
      timeline.forEach((checkpoint) => {
        if (!isRecord(checkpoint)) {
          return;
        }
        const sanitizedRandomOutcomes = sanitizePersistedRandomOutcomes(
          checkpoint,
          projectData,
        );
        if (sanitizedRandomOutcomes) {
          checkpoint.randomOutcomeVersion = RANDOM_OUTCOME_VERSION;
          if (
            JSON.stringify(checkpoint.randomOutcomes) !==
            JSON.stringify(sanitizedRandomOutcomes)
          ) {
            checkpoint.randomOutcomes = sanitizedRandomOutcomes;
          }
        } else {
          delete checkpoint.randomOutcomeVersion;
          delete checkpoint.randomOutcomes;
        }
      });
    });
  });
  return reconciledSaveSlots;
};

const normalizeLoadedViewedRegistryEntry = (
  entry,
  type,
  index,
  path = "viewedRegistry",
) => {
  const keyName = type === "sections" ? "sectionId" : "resourceId";

  if (typeof entry === "string" || typeof entry === "number") {
    return {
      [keyName]: String(entry),
    };
  }

  if (!isRecord(entry)) {
    throw new Error(`Malformed ${path}.${type}[${index}] entry.`);
  }

  if (typeof entry[keyName] !== "string" || entry[keyName].length === 0) {
    throw new Error(
      `Malformed ${path}.${type}[${index}] entry: missing ${keyName}.`,
    );
  }

  if (type === "sections") {
    const normalizedEntry = {
      sectionId: entry.sectionId,
    };

    if (
      entry.lastLineId !== undefined &&
      entry.lastLineId !== null &&
      typeof entry.lastLineId !== "string"
    ) {
      throw new Error(
        `Malformed ${path}.sections[${index}] entry: invalid lastLineId.`,
      );
    }

    if (typeof entry.lastLineId === "string" && entry.lastLineId.length > 0) {
      normalizedEntry.lastLineId = entry.lastLineId;
    }

    return normalizedEntry;
  }

  return {
    resourceId: entry.resourceId,
  };
};

const normalizeLoadedViewedRegistry = (
  registryValue,
  path = "viewedRegistry",
) => {
  if (registryValue === undefined) {
    return createDefaultViewedRegistry();
  }

  if (!isRecord(registryValue)) {
    throw new Error(`Malformed ${path}.`);
  }

  if (
    registryValue.sections !== undefined &&
    !Array.isArray(registryValue.sections)
  ) {
    throw new Error(`Malformed ${path}.sections.`);
  }

  if (
    registryValue.resources !== undefined &&
    !Array.isArray(registryValue.resources)
  ) {
    throw new Error(`Malformed ${path}.resources.`);
  }

  const sections = registryValue.sections ?? [];
  const resources = registryValue.resources ?? [];

  return {
    sections: Object.values(
      Object.fromEntries(
        sections.map((entry, index) => {
          const normalizedEntry = normalizeLoadedViewedRegistryEntry(
            entry,
            "sections",
            index,
            path,
          );
          return [normalizedEntry.sectionId, normalizedEntry];
        }),
      ),
    ),
    resources: Object.values(
      Object.fromEntries(
        resources.map((entry, index) => {
          const normalizedEntry = normalizeLoadedViewedRegistryEntry(
            entry,
            "resources",
            index,
            path,
          );
          return [normalizedEntry.resourceId, normalizedEntry];
        }),
      ),
    ),
  };
};

const normalizeLoadedReplayRegistry = (
  registryValue,
  path = "accountReplayRegistry",
) => {
  if (registryValue === undefined) {
    return createDefaultReplayRegistry();
  }
  if (!isRecord(registryValue)) {
    throw new Error(`Malformed ${path}.`);
  }
  if (
    registryValue.sceneIds !== undefined &&
    !Array.isArray(registryValue.sceneIds)
  ) {
    throw new Error(`Malformed ${path}.sceneIds.`);
  }

  const sceneIds = registryValue.sceneIds ?? [];
  return {
    sceneIds: [
      ...new Set(
        sceneIds.map((sceneId, index) => {
          if (typeof sceneId !== "string" || sceneId.length === 0) {
            throw new Error(`Malformed ${path}.sceneIds[${index}] entry.`);
          }
          return sceneId;
        }),
      ),
    ],
  };
};

const normalizeLoadedReadPointer = (pointer, projectData, path) => {
  if (!isRecord(pointer)) {
    throw new Error(`Malformed save slot ${path}.`);
  }

  const { sectionId, lineId } = pointer;
  if (typeof sectionId !== "string" || sectionId.length === 0) {
    throw new Error(`Malformed save slot ${path}: missing sectionId.`);
  }
  if (typeof lineId !== "string" || lineId.length === 0) {
    throw new Error(`Malformed save slot ${path}: missing lineId.`);
  }

  const { sceneId, section } = findSectionInProjectData(projectData, sectionId);
  if (!section) {
    throw new Error(
      `Malformed save slot ${path}: section "${sectionId}" does not exist in projectData.`,
    );
  }

  const lineExists = section.lines?.some((line) => line.id === lineId);
  if (!lineExists) {
    throw new Error(
      `Malformed save slot ${path}: line "${lineId}" does not exist in section "${sectionId}".`,
    );
  }

  return {
    sceneId,
    sectionId,
    lineId,
  };
};

const getInitialProjectPointer = (projectData) => {
  const sceneId = projectData.story.initialSceneId;
  const scene = getOwnProperty(projectData.story.scenes, sceneId);
  const sectionId = scene.initialSectionId;
  const section = getOwnProperty(scene.sections, sectionId);
  return normalizeLoadedReadPointer(
    {
      sceneId,
      sectionId,
      lineId: section.initialLineId ?? section.lines[0].id,
    },
    projectData,
    "projectData initial pointer",
  );
};

const hasResolvableInitialProjectPointer = (projectData) => {
  try {
    getInitialProjectPointer(projectData);
    return true;
  } catch {
    return false;
  }
};

const resolveCompatibleReadPointer = (context, projectData, path) => {
  const sourcePointer = context?.pointers?.read;
  if (
    !isRecord(sourcePointer) ||
    typeof sourcePointer.sectionId !== "string" ||
    sourcePointer.sectionId.length === 0 ||
    typeof sourcePointer.lineId !== "string" ||
    sourcePointer.lineId.length === 0
  ) {
    return normalizeLoadedReadPointer(sourcePointer, projectData, path);
  }

  try {
    return normalizeLoadedReadPointer(sourcePointer, projectData, path);
  } catch {
    const timeline = Array.isArray(context?.rollback?.timeline)
      ? context.rollback.timeline
      : [];
    const currentIndex = Number.isInteger(context?.rollback?.currentIndex)
      ? Math.min(context.rollback.currentIndex, timeline.length - 1)
      : timeline.length - 1;
    for (let index = currentIndex; index >= 0; index -= 1) {
      try {
        return normalizeLoadedReadPointer(
          timeline[index],
          projectData,
          `${path} compatibility checkpoint`,
        );
      } catch {
        // Continue toward the nearest earlier authored checkpoint.
      }
    }
    return getInitialProjectPointer(projectData);
  }
};

const isSameRollbackPointer = (left, right) =>
  left?.sectionId === right?.sectionId && left?.lineId === right?.lineId;

const getRollbackLine = (projectData, checkpoint) => {
  const { section } = findSectionInProjectData(
    projectData,
    checkpoint?.sectionId,
  );
  return section?.lines?.find((line) => line.id === checkpoint?.lineId);
};

const normalizeLoadedDialogueHistory = (dialogueHistory, projectData, path) => {
  if (!isRecord(dialogueHistory)) {
    throw new Error(`Malformed save slot ${path}.`);
  }
  if (!Array.isArray(dialogueHistory.entries)) {
    throw new Error(`Malformed save slot ${path}.entries.`);
  }
  if (!Number.isInteger(dialogueHistory.currentLength)) {
    throw new Error(`Malformed save slot ${path}.currentLength.`);
  }
  if (!Array.isArray(dialogueHistory.checkpointLengths)) {
    throw new Error(`Malformed save slot ${path}.checkpointLengths.`);
  }

  const entries = [];
  const retainedEntryCounts = [0];
  let previousSourceEntryWasRetained = false;
  dialogueHistory.entries.forEach((entry, entryIndex) => {
    if (!isRecord(entry)) {
      throw new Error(`Malformed save slot ${path}.entries[${entryIndex}].`);
    }
    if (typeof entry.sectionId !== "string" || entry.sectionId.length === 0) {
      throw new Error(
        `Malformed save slot ${path}.entries[${entryIndex}]: missing sectionId.`,
      );
    }
    if (typeof entry.lineId !== "string" || entry.lineId.length === 0) {
      throw new Error(
        `Malformed save slot ${path}.entries[${entryIndex}]: missing lineId.`,
      );
    }
    if (
      entry.appendToPrevious !== undefined &&
      typeof entry.appendToPrevious !== "boolean"
    ) {
      throw new Error(
        `Malformed save slot ${path}.entries[${entryIndex}].appendToPrevious.`,
      );
    }

    const { section } = findSectionInProjectData(projectData, entry.sectionId);
    const lineExists = section?.lines?.some((line) => line.id === entry.lineId);
    if (!lineExists) {
      previousSourceEntryWasRetained = false;
      retainedEntryCounts.push(entries.length);
      return;
    }

    entries.push({
      sectionId: entry.sectionId,
      lineId: entry.lineId,
      ...(entry.appendToPrevious === true &&
      previousSourceEntryWasRetained &&
      entries.length > 0
        ? { appendToPrevious: true }
        : {}),
    });
    previousSourceEntryWasRetained = true;
    retainedEntryCounts.push(entries.length);
  });

  if (
    dialogueHistory.currentLength < 0 ||
    dialogueHistory.currentLength > dialogueHistory.entries.length
  ) {
    throw new Error(
      `Malformed save slot ${path}.currentLength: must reference the retained entries.`,
    );
  }

  const checkpointLengths = dialogueHistory.checkpointLengths.map(
    (length, checkpointIndex) => {
      if (
        !Number.isInteger(length) ||
        length < 0 ||
        length > dialogueHistory.entries.length
      ) {
        throw new Error(
          `Malformed save slot ${path}.checkpointLengths[${checkpointIndex}].`,
        );
      }
      return retainedEntryCounts[length];
    },
  );

  return {
    entries,
    currentLength: retainedEntryCounts[dialogueHistory.currentLength],
    checkpointLengths,
  };
};

const isDialogueHistoryLine = (projectData, pointer) =>
  isRecord(getRollbackLine(projectData, pointer)?.actions?.dialogue);

const isForwardDialogueHistoryContinuation = (
  projectData,
  previousEntry,
  pointer,
) => {
  if (!previousEntry || previousEntry.sectionId !== pointer.sectionId) {
    return false;
  }
  const { section } = findSectionInProjectData(projectData, pointer.sectionId);
  const currentIndex = section?.lines?.findIndex(
    (line) => line.id === pointer.lineId,
  );
  if (typeof currentIndex !== "number" || currentIndex <= 0) {
    return false;
  }

  const previousDialogueLine = section.lines
    .slice(0, currentIndex)
    .findLast((line) => isRecord(line.actions?.dialogue));
  return previousDialogueLine?.id === previousEntry.lineId;
};

const rebuildLegacyDialogueHistory = (rollback, projectData) => {
  const history = createDefaultDialogueHistoryState();

  rollback.timeline.forEach((checkpoint) => {
    if (
      checkpoint.returnable !== false &&
      isDialogueHistoryLine(projectData, checkpoint)
    ) {
      const line = getRollbackLine(projectData, checkpoint);
      const previousEntry = history.entries.at(-1);
      const appendToPrevious =
        line.actions.dialogue.append === true &&
        isForwardDialogueHistoryContinuation(
          projectData,
          previousEntry,
          checkpoint,
        );
      history.entries.push({
        sectionId: checkpoint.sectionId,
        lineId: checkpoint.lineId,
        ...(appendToPrevious ? { appendToPrevious: true } : {}),
      });
    }
    history.checkpointLengths.push(history.entries.length);
  });

  history.currentLength = history.checkpointLengths[rollback.currentIndex] ?? 0;
  return history.entries.length > 0 ? history : null;
};

const synchronizeLoadedDialogueHistory = (
  dialogueHistory,
  rollback,
  sourceCheckpointIndexes,
  sourceTimelineLength,
) => {
  if (sourceCheckpointIndexes.length !== rollback.timeline.length) {
    throw new Error(
      "Malformed save slot dialogueHistory.checkpointLengths: rollback checkpoint mapping is incomplete.",
    );
  }
  if (dialogueHistory.checkpointLengths.length !== sourceTimelineLength) {
    throw new Error(
      "Malformed save slot dialogueHistory.checkpointLengths: expected one length per rollback checkpoint.",
    );
  }

  dialogueHistory.checkpointLengths = sourceCheckpointIndexes.map(
    (sourceIndex) =>
      sourceIndex === null
        ? dialogueHistory.currentLength
        : dialogueHistory.checkpointLengths[sourceIndex],
  );

  let previousLength = 0;
  dialogueHistory.checkpointLengths.forEach((length, checkpointIndex) => {
    if (length < previousLength) {
      throw new Error(
        `Malformed save slot dialogueHistory.checkpointLengths[${checkpointIndex}]: lengths must be chronological.`,
      );
    }
    previousLength = length;
  });

  return dialogueHistory;
};

const normalizeLoadedRollback = (rollback, readPointer, projectData) => {
  if (!isRecord(rollback) || !Array.isArray(rollback.timeline)) {
    return {
      rollback: createRollbackState({
        pointer: readPointer,
        replayStartIndex: 1,
      }),
      sourceCheckpointIndexes: [null],
      sourceTimelineLength: 0,
    };
  }

  const sourceCheckpointIndexes = [];
  const timeline = rollback.timeline.flatMap((checkpoint, index) => {
    if (!isRecord(checkpoint)) {
      return [];
    }

    // Versioned random ledgers are compatibility-critical: malformed or
    // duplicate records must reject the load instead of silently rerolling.
    const sanitizedRandomOutcomes = sanitizePersistedRandomOutcomes(checkpoint);
    try {
      const normalizedPointer = normalizeLoadedReadPointer(
        checkpoint,
        projectData,
        `rollback.timeline[${index}]`,
      );
      const reconciledRandomOutcomes = sanitizedRandomOutcomes
        ? reconcilePersistedRandomOutcomes(
            sanitizedRandomOutcomes,
            normalizedPointer,
            projectData,
          )
        : undefined;
      const normalizedCheckpoint = createRollbackCheckpoint({
        sectionId: normalizedPointer.sectionId,
        lineId: normalizedPointer.lineId,
        rollbackPolicy: checkpoint.rollbackPolicy,
        returnable: checkpoint.returnable,
        ...(reconciledRandomOutcomes
          ? {
              randomOutcomeVersion: RANDOM_OUTCOME_VERSION,
              randomOutcomes: reconciledRandomOutcomes,
            }
          : {}),
      });
      const sanitizedExecutedActions = sanitizePersistedRollbackExecutedActions(
        cloneStateValue(checkpoint.executedActions),
        projectData,
      );
      if (sanitizedExecutedActions) {
        normalizedCheckpoint.executedActions = sanitizedExecutedActions;
      }

      sourceCheckpointIndexes.push(index);
      return [normalizedCheckpoint];
    } catch {
      return [];
    }
  });

  if (timeline.length === 0) {
    return {
      rollback: createRollbackState({
        pointer: readPointer,
        replayStartIndex: 1,
      }),
      sourceCheckpointIndexes: [null],
      sourceTimelineLength: rollback.timeline.length,
    };
  }

  const sourceCurrentIndex =
    typeof rollback.currentIndex === "number"
      ? Math.trunc(rollback.currentIndex)
      : rollback.timeline.length - 1;
  let currentIndex = sourceCheckpointIndexes.indexOf(sourceCurrentIndex);

  if (currentIndex < 0) {
    currentIndex = timeline.length - 1;
  }

  const checkpointAtCurrentIndex = timeline[currentIndex];
  if (
    checkpointAtCurrentIndex?.sectionId !== readPointer.sectionId ||
    checkpointAtCurrentIndex?.lineId !== readPointer.lineId
  ) {
    const matchingIndex = timeline.findLastIndex(
      (checkpoint) =>
        checkpoint.sectionId === readPointer.sectionId &&
        checkpoint.lineId === readPointer.lineId,
    );

    if (matchingIndex >= 0) {
      currentIndex = matchingIndex;
    } else {
      timeline.push(
        createRollbackCheckpoint({
          sectionId: readPointer.sectionId,
          lineId: readPointer.lineId,
        }),
      );
      sourceCheckpointIndexes.push(null);
      currentIndex = timeline.length - 1;
    }
  }

  const replayStartIndex =
    typeof rollback.replayStartIndex === "number"
      ? Math.min(
          Math.max(Math.trunc(rollback.replayStartIndex), 0),
          currentIndex,
        )
      : 0;

  return {
    rollback: {
      currentIndex,
      isRestoring: false,
      replayStartIndex,
      timeline,
    },
    sourceCheckpointIndexes,
    sourceTimelineLength: rollback.timeline.length,
  };
};

const normalizeLoadedContext = (context, projectData, index) => {
  if (!isRecord(context)) {
    throw new Error(`Malformed save slot contexts[${index}] entry.`);
  }

  const contextVariableDefaults =
    getRollbackContextVariableDefaults(projectData);
  const readPointer = resolveCompatibleReadPointer(
    context,
    projectData,
    `contexts[${index}].pointers.read`,
  );

  if (context.variables !== undefined && !isRecord(context.variables)) {
    throw new Error(`Malformed save slot contexts[${index}].variables entry.`);
  }
  if (context.runtime !== undefined && !isRecord(context.runtime)) {
    throw new Error(`Malformed save slot contexts[${index}].runtime entry.`);
  }

  const loadedContextVariables = context.variables
    ? filterStoredVariables(
        cloneStateValue(context.variables),
        projectData.resources?.variables ?? {},
        { allowedScopes: ["context"] },
      )
    : {};
  const loadedContextRuntime = createInitialContextRuntimeState({
    loadedContextRuntime: isRecord(context.runtime)
      ? cloneStateValue(context.runtime)
      : {},
  });

  const { rollback, sourceCheckpointIndexes, sourceTimelineLength } =
    normalizeLoadedRollback(context.rollback, readPointer, projectData);
  const dialogueHistory =
    context.dialogueHistory === undefined
      ? rebuildLegacyDialogueHistory(rollback, projectData)
      : synchronizeLoadedDialogueHistory(
          normalizeLoadedDialogueHistory(
            context.dialogueHistory,
            projectData,
            `contexts[${index}].dialogueHistory`,
          ),
          rollback,
          sourceCheckpointIndexes,
          sourceTimelineLength,
        );

  const normalizedContext = {
    currentPointerMode: "read",
    pointers: {
      read: readPointer,
    },
    configuration: isRecord(context.configuration)
      ? cloneStateValue(context.configuration)
      : {},
    views: Array.isArray(context.views) ? cloneStateValue(context.views) : [],
    bgm: isRecord(context.bgm)
      ? cloneStateValue(context.bgm)
      : {
          resourceId: undefined,
        },
    variables: {
      ...contextVariableDefaults,
      ...loadedContextVariables,
    },
    ...(dialogueHistory ? { dialogueHistory } : {}),
    rollback,
  };

  if (loadedContextRuntime) {
    normalizedContext.runtime = loadedContextRuntime;
  }

  return normalizedContext;
};

const normalizeLoadedSlotState = (slotState, projectData) => {
  if (!isRecord(slotState)) {
    throw new Error("Malformed save slot state.");
  }

  if (!Array.isArray(slotState.contexts) || slotState.contexts.length === 0) {
    throw new Error(
      "Malformed save slot state: contexts must be a non-empty array.",
    );
  }

  return {
    contexts: slotState.contexts.map((context, index) =>
      normalizeLoadedContext(context, projectData, index),
    ),
  };
};

const normalizeLoadedSaveSlot = (saveSlot, projectData) => {
  if (!isRecord(saveSlot)) {
    throw new Error("Malformed save slot.");
  }

  const formatVersion = normalizeSaveSlotFormatVersion(saveSlot.formatVersion);

  return {
    ...saveSlot,
    formatVersion,
    state: normalizeLoadedSlotState(saveSlot.state, projectData),
  };
};

const normalizeConfirmDialogActionBatch = (
  actions,
  fieldName,
  { required = false } = {},
) => {
  if (actions === undefined) {
    if (required) {
      throw new Error(`showConfirmDialog requires ${fieldName}`);
    }

    return {
      hideConfirmDialog: {},
    };
  }

  if (!actions || typeof actions !== "object" || Array.isArray(actions)) {
    throw new Error(`showConfirmDialog ${fieldName} must be an action object`);
  }

  const normalizedActions = cloneStateValue(actions);
  const hideConfirmDialog = normalizedActions.hideConfirmDialog ?? {};
  delete normalizedActions.hideConfirmDialog;
  return {
    hideConfirmDialog,
    ...normalizedActions,
  };
};

const normalizeConfirmDialogPayload = (payload = {}) => {
  if (!payload?.resourceId) {
    throw new Error("showConfirmDialog requires resourceId");
  }

  return {
    resourceId: payload.resourceId,
    confirmActions: normalizeConfirmDialogActionBatch(
      payload.confirmActions,
      "confirmActions",
      { required: true },
    ),
    cancelActions: normalizeConfirmDialogActionBatch(
      payload.cancelActions,
      "cancelActions",
    ),
  };
};

const clearConfirmDialog = (state) => {
  if (Object.prototype.hasOwnProperty.call(state.global, "confirmDialog")) {
    state.global.confirmDialog = null;
  }
};

const ensureFormDrafts = (state) => {
  if (!isRecord(state.global.formDrafts)) {
    state.global.formDrafts = {};
  }

  return state.global.formDrafts;
};

const clearFormDrafts = (state) => {
  if (Object.prototype.hasOwnProperty.call(state.global, "formDrafts")) {
    state.global.formDrafts = {};
  }
};

const normalizeScreenTransitionPayload = (screenTransition) => {
  if (!isRecord(screenTransition) || !screenTransition.animations) {
    return undefined;
  }

  return {
    animations: cloneStateValue(screenTransition.animations),
  };
};

const setPendingScreenTransition = (state, screenTransition) => {
  const pendingScreenTransition =
    normalizeScreenTransitionPayload(screenTransition);

  if (pendingScreenTransition) {
    state.global.pendingScreenTransition = pendingScreenTransition;
    return;
  }

  delete state.global.pendingScreenTransition;
};

const getFormId = (form) => {
  const id = form?.id ?? form?.resourceId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
};

const buildFormKey = (pointer, formId) => {
  const sectionId = pointer?.sectionId;
  const lineId = pointer?.lineId;
  if (!sectionId || !lineId || !formId) {
    return undefined;
  }

  return `${sectionId}:${lineId}:${formId}`;
};

const normalizeFormValue = (value) => String(value ?? "");

const normalizeFormStoredValue = (field, value) => {
  const normalizedValue = normalizeFormValue(value);
  return field?.trim === true ? normalizedValue.trim() : normalizedValue;
};

const getFormFieldDefinitions = (form) => {
  if (!isRecord(form?.fields)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(form.fields)
      .filter(([, field]) => isRecord(field))
      .map(([fieldId, field]) => [
        fieldId,
        {
          id: fieldId,
          ...cloneStateValue(field),
        },
      ]),
  );
};

const getFormDraft = (state, formKey) => {
  if (!formKey || !isRecord(state.global.formDrafts)) {
    return undefined;
  }

  const draft = state.global.formDrafts[formKey];
  return isRecord(draft) ? draft : undefined;
};

const ensureFormDraft = (state, formKey) => {
  const formDrafts = ensureFormDrafts(state);
  if (!isRecord(formDrafts[formKey])) {
    formDrafts[formKey] = {
      values: {},
      touched: {},
      errors: {},
      submitted: false,
    };
  }

  const draft = formDrafts[formKey];
  if (!isRecord(draft.values)) {
    draft.values = {};
  }
  if (!isRecord(draft.touched)) {
    draft.touched = {};
  }
  if (!isRecord(draft.errors)) {
    draft.errors = {};
  }
  if (typeof draft.submitted !== "boolean") {
    draft.submitted = false;
  }

  return draft;
};

const validateFormFieldValue = (field, value) => {
  const storedValue = normalizeFormStoredValue(field, value);
  if (field?.required === true && storedValue.length === 0) {
    return "required";
  }

  return null;
};

const selectPresentationStateForPointer = ({ state, pointer }, offset = 0) => {
  if (pointer?.sectionId == null || pointer?.lineId == null) {
    return offset < 0 ? null : {};
  }

  const projectData = isDraft(state.projectData)
    ? current(state.projectData)
    : state.projectData;
  const { section } = findSectionInProjectData(projectData, pointer.sectionId);
  return selectSectionPresentation(
    projectData,
    section,
    pointer.lineId,
    offset,
  );
};

const buildFormTemplateData = ({ state, form, pointer }) => {
  if (!form?.resourceId) {
    return null;
  }

  const formId = getFormId(form);
  const formKey = buildFormKey(pointer, formId);
  if (!formId || !formKey) {
    return null;
  }

  const draft = getFormDraft(state, formKey);
  const fieldDefinitions = getFormFieldDefinitions(form);
  const variables = selectAllVariables({ state });
  const fields = {};
  const fieldList = [];
  const values = {};
  let valid = true;

  Object.entries(fieldDefinitions).forEach(([fieldId, field]) => {
    const initialValue = normalizeFormValue(variables?.[field.variableId]);
    const value = Object.prototype.hasOwnProperty.call(
      draft?.values ?? {},
      fieldId,
    )
      ? normalizeFormValue(draft.values[fieldId])
      : initialValue;
    const touched = draft?.touched?.[fieldId] === true;
    const fieldError = validateFormFieldValue(field, value);
    const visibleError = draft?.submitted || touched ? fieldError : null;
    const maxLength =
      typeof field.maxLength === "number"
        ? Math.max(0, Math.round(field.maxLength))
        : undefined;
    const renderedField = {
      id: fieldId,
      variableId: field.variableId,
      value,
      initialValue,
      valid: !fieldError,
      error: visibleError,
      touched,
      required: field.required === true,
      trim: field.trim === true,
      placeholder:
        field.placeholder === undefined ? "" : String(field.placeholder),
      multiline: field.multiline === true,
      ...(maxLength !== undefined ? { maxLength } : {}),
    };

    if (fieldError) {
      valid = false;
    }

    fields[fieldId] = renderedField;
    fieldList.push(renderedField);
    values[fieldId] = value;
  });

  return {
    id: formId,
    key: formKey,
    resourceId: form.resourceId,
    animations: form.animations,
    valid,
    submitted: draft?.submitted === true,
    fields,
    fieldList,
    values,
    submitActions: {
      submitForm: {
        formKey,
        actions: cloneStateValue(form.submitActions ?? {}),
      },
    },
    cancelActions: {
      cancelForm: {
        formKey,
        actions: cloneStateValue(form.cancelActions ?? {}),
      },
    },
  };
};

const ROLLBACK_ACTION_SOURCE_LINE = "line";
const ROLLBACK_ACTION_SOURCE_INTERACTION = "interaction";

const createRollbackCheckpoint = ({
  sectionId,
  lineId,
  rollbackPolicy,
  returnable,
  randomOutcomeVersion,
  randomOutcomes,
}) => ({
  sectionId,
  lineId,
  rollbackPolicy: rollbackPolicy ?? "free",
  ...(typeof returnable === "boolean" ? { returnable } : {}),
  ...(randomOutcomeVersion === RANDOM_OUTCOME_VERSION
    ? {
        randomOutcomeVersion: RANDOM_OUTCOME_VERSION,
        randomOutcomes: cloneStateValue(randomOutcomes ?? []),
      }
    : {}),
});

const getRollbackContextVariableDefaults = (projectData) => {
  const projectDataSource = isDraft(projectData)
    ? current(projectData)
    : projectData;
  const { contextVariableDefaultValues } = getDefaultVariablesFromProjectData(
    projectDataSource ?? {},
  );
  return cloneStateValue(contextVariableDefaultValues);
};

const createDefaultContextRuntimeState = () => ({
  ...cloneStateValue(CONTEXT_RUNTIME_DEFAULTS),
});

const normalizeLoadedRuntimeFields = ({
  loadedRuntime,
  runtimeIds,
  defaults = {},
  path,
}) => {
  if (loadedRuntime === undefined) {
    return {
      runtimeState: cloneStateValue(defaults),
      hasLoadedValues: false,
    };
  }

  if (!isRecord(loadedRuntime)) {
    throw new Error(`Malformed ${path}.`);
  }

  const runtimeState = cloneStateValue(defaults);
  let hasLoadedValues = false;

  runtimeIds.forEach((runtimeId) => {
    if (loadedRuntime[runtimeId] === undefined) {
      return;
    }

    runtimeState[runtimeId] = normalizeRuntimeValue(
      runtimeId,
      cloneStateValue(loadedRuntime[runtimeId]),
    );
    hasLoadedValues = true;
  });

  return {
    runtimeState,
    hasLoadedValues,
  };
};

const createInitialGlobalRuntimeState = ({
  projectData,
  loadedGlobalRuntime = {},
}) => {
  return normalizeLoadedRuntimeFields({
    loadedRuntime: loadedGlobalRuntime,
    runtimeIds: PERSISTED_GLOBAL_RUNTIME_FIELDS,
    defaults: resolveProjectRuntimeDefaults(projectData),
    path: "global.runtime",
  }).runtimeState;
};

const createInitialContextRuntimeState = ({ loadedContextRuntime = {} }) => {
  const { runtimeState, hasLoadedValues } = normalizeLoadedRuntimeFields({
    loadedRuntime: loadedContextRuntime,
    runtimeIds: CONTEXT_RUNTIME_FIELDS,
    defaults: createDefaultContextRuntimeState(),
    path: "context.runtime",
  });

  return hasLoadedValues ? runtimeState : undefined;
};

const getCurrentContext = (state) => {
  const contexts = Array.isArray(state?.contexts) ? state.contexts : [];
  return contexts[contexts.length - 1];
};

const getActiveSceneReplayContext = (state) => {
  const context = getCurrentContext(state);
  return context?.kind === "sceneReplay" && isRecord(context.sceneReplay)
    ? context
    : null;
};

const applySceneReplayInitialVariables = (state, context) => {
  const sceneId = context?.sceneReplay?.sceneId;
  const replay = state.projectData?.resources?.sceneReplay?.replays?.find(
    (candidate) => candidate.sceneId === sceneId,
  );
  Object.entries(replay?.initialVariables ?? {}).forEach(
    ([variableId, value]) => {
      context.variables[variableId] = cloneStateValue(value);
    },
  );
};

const captureSceneReplayReturnState = (state) => ({
  autoMode: state.global.autoMode,
  skipMode: state.global.skipMode,
  dialogueUIHidden: state.global.dialogueUIHidden,
  nextLineConfig: cloneStateValue(state.global.nextLineConfig),
  overlayStack: cloneStateValue(state.global.overlayStack),
  confirmDialog: cloneStateValue(state.global.confirmDialog),
  formDrafts: cloneStateValue(state.global.formDrafts),
  isLineCompleted: state.global.isLineCompleted,
  ...(state.global.isDialogueHistoryShowing === undefined
    ? {}
    : {
        isDialogueHistoryShowing: state.global.isDialogueHistoryShowing,
      }),
  ...(state.global.pendingScreenTransition === undefined
    ? {}
    : {
        pendingScreenTransition: cloneStateValue(
          state.global.pendingScreenTransition,
        ),
      }),
});

const prepareSceneReplayTransientState = (state) => {
  state.global.autoMode = false;
  state.global.skipMode = false;
  state.global.dialogueUIHidden = false;
  delete state.global.isDialogueHistoryShowing;
  delete state.global.pendingScreenTransition;
  state.global.nextLineConfig = createDefaultNextLineConfig();
  state.global.overlayStack = [];
  state.global.confirmDialog = null;
  state.global.formDrafts = {};
  state.global.isLineCompleted = true;
  state.global.pendingEffects.push(
    { name: "clearAutoNextTimer" },
    { name: "clearSkipNextTimer" },
    { name: "clearNextLineConfigTimer" },
  );
};

const restoreSceneReplayReturnState = (state, returnState) => {
  state.global.autoMode = returnState.autoMode;
  state.global.skipMode = returnState.skipMode;
  state.global.dialogueUIHidden = returnState.dialogueUIHidden;
  state.global.nextLineConfig = cloneStateValue(returnState.nextLineConfig);
  state.global.overlayStack = cloneStateValue(returnState.overlayStack);
  state.global.confirmDialog = cloneStateValue(returnState.confirmDialog);
  state.global.formDrafts = cloneStateValue(returnState.formDrafts);
  state.global.isLineCompleted = returnState.isLineCompleted;

  if (returnState.isDialogueHistoryShowing === undefined) {
    delete state.global.isDialogueHistoryShowing;
  } else {
    state.global.isDialogueHistoryShowing =
      returnState.isDialogueHistoryShowing;
  }
  if (returnState.pendingScreenTransition === undefined) {
    delete state.global.pendingScreenTransition;
  } else {
    state.global.pendingScreenTransition = cloneStateValue(
      returnState.pendingScreenTransition,
    );
  }

  state.global.pendingEffects.push(
    { name: "clearAutoNextTimer" },
    { name: "clearSkipNextTimer" },
    { name: "clearNextLineConfigTimer" },
  );

  const activeInteraction = selectActiveInteraction({ state });
  if (
    state.global.autoMode &&
    state.global.isLineCompleted &&
    !activeInteraction &&
    doesAutoModeTimeCurrentLine(state)
  ) {
    state.global.pendingEffects.push({
      name: "startAutoNextTimer",
      payload: {
        delay: selectAutoForwardTimerDelay({ state }),
      },
    });
  }
  if (
    state.global.skipMode &&
    !activeInteraction &&
    isReaderAdvanceAllowed(state)
  ) {
    state.global.pendingEffects.push({ name: "startSkipNextTimer" });
  }
  if (
    state.global.nextLineConfig.auto?.enabled &&
    !activeInteraction &&
    (state.global.nextLineConfig.auto.trigger === "fromStart" ||
      state.global.isLineCompleted)
  ) {
    state.global.pendingEffects.push({
      name: "nextLineConfigTimer",
      payload: { delay: state.global.nextLineConfig.auto.delay },
    });
  }
};

const ensureContextRuntimeState = (context) => {
  if (!context.runtime) {
    context.runtime = createDefaultContextRuntimeState();
    return context.runtime;
  }

  CONTEXT_RUNTIME_FIELDS.forEach((runtimeId) => {
    if (context.runtime[runtimeId] === undefined) {
      context.runtime[runtimeId] = cloneStateValue(
        CONTEXT_RUNTIME_DEFAULTS[runtimeId],
      );
    }
  });

  return context.runtime;
};

const getPersistedGlobalRuntime = (state) => {
  return pickPersistedGlobalRuntime(state.global);
};

const queueGlobalRuntimePersistence = (state) => {
  state.global.pendingEffects.push({
    name: "saveGlobalRuntime",
    payload: {
      globalRuntime: getPersistedGlobalRuntime(state),
    },
  });
};

const applyRuntimeValue = (state, runtimeId, value) => {
  const normalizedValue = normalizeRuntimeValue(runtimeId, value);

  if (runtimeId in CONTEXT_RUNTIME_DEFAULTS) {
    const context = getCurrentContext(state);
    if (!context) {
      return normalizedValue;
    }

    const runtimeState = ensureContextRuntimeState(context);
    runtimeState[runtimeId] = normalizedValue;
    return normalizedValue;
  }

  state.global[runtimeId] = normalizedValue;
  return normalizedValue;
};

const createDefaultContextState = ({
  pointer,
  projectData,
  kind,
  sceneReplay,
}) => ({
  ...(kind === undefined ? {} : { kind }),
  ...(sceneReplay === undefined
    ? {}
    : { sceneReplay: cloneStateValue(sceneReplay) }),
  currentPointerMode: "read",
  pointers: {
    read: cloneStateValue(pointer),
  },
  configuration: {},
  views: [],
  bgm: createDefaultBgmState(),
  variables: getRollbackContextVariableDefaults(projectData),
  rollback: createRollbackState({
    pointer,
  }),
});

const ensureReadPointerState = (context) => {
  if (!context) {
    return null;
  }

  context.currentPointerMode = "read";

  if (!isRecord(context.pointers)) {
    context.pointers = {};
  }

  if (Object.prototype.hasOwnProperty.call(context.pointers, "history")) {
    delete context.pointers.history;
  }

  return context.pointers;
};

const resetCurrentStoryState = (state, { queueRender = true } = {}) => {
  const lastContext = state.contexts?.[state.contexts.length - 1];
  const readPointer = lastContext?.pointers?.read;

  if (!lastContext || !readPointer?.sectionId || !readPointer?.lineId) {
    return null;
  }

  const resetContext = createDefaultContextState({
    pointer: readPointer,
    projectData: state.projectData,
  });

  state.contexts[state.contexts.length - 1] = resetContext;
  resetStoryStateTransientGlobals(state, { queueRender });

  return resetContext;
};

const resetStoryStateTransientGlobals = (
  state,
  { queueRender = true } = {},
) => {
  state.global.autoMode = false;
  state.global.skipMode = false;
  state.global.dialogueUIHidden = false;
  delete state.global.isDialogueHistoryShowing;
  clearConfirmDialog(state);
  clearFormDrafts(state);
  state.global.nextLineConfig = createDefaultNextLineConfig();
  state.global.overlayStack = [];
  state.global.isLineCompleted = true;
  resetMusicRoomPlayer(state);

  state.global.pendingEffects.push(
    { name: "clearAutoNextTimer" },
    { name: "clearSkipNextTimer" },
    { name: "clearNextLineConfigTimer" },
  );

  if (queueRender) {
    state.global.pendingEffects.push({ name: "render" });
  }
};

const removeLegacyRollbackBaseline = (rollback) => {
  if (!rollback || !("baselineVariables" in rollback)) {
    return;
  }

  delete rollback.baselineVariables;
};

const createRollbackState = ({ pointer, replayStartIndex = 0 }) => {
  const hasInitialPointer = pointer?.sectionId && pointer?.lineId;

  return {
    currentIndex: hasInitialPointer ? 0 : -1,
    isRestoring: false,
    replayStartIndex,
    timeline: hasInitialPointer
      ? [
          createRollbackCheckpoint({
            sectionId: pointer.sectionId,
            lineId: pointer.lineId,
          }),
        ]
      : [],
  };
};

const ensureRollbackState = (lastContext, options = {}) => {
  if (lastContext?.rollback) {
    removeLegacyRollbackBaseline(lastContext.rollback);
    if (!Array.isArray(lastContext.rollback.timeline)) {
      lastContext.rollback.timeline = [];
    }
    if (typeof lastContext.rollback.currentIndex !== "number") {
      lastContext.rollback.currentIndex =
        lastContext.rollback.timeline.length > 0
          ? lastContext.rollback.timeline.length - 1
          : -1;
    }
    if (typeof lastContext.rollback.isRestoring !== "boolean") {
      lastContext.rollback.isRestoring = false;
    }
    if (typeof lastContext.rollback.replayStartIndex !== "number") {
      lastContext.rollback.replayStartIndex = 0;
    }
    return lastContext.rollback;
  }

  const pointer = lastContext?.pointers?.read;
  lastContext.rollback = createRollbackState({
    pointer,
    replayStartIndex: options.compatibilityAnchor ? 1 : 0,
  });
  return lastContext.rollback;
};

const appendRollbackCheckpoint = (state, payload) => {
  const lastContext = state.contexts?.[state.contexts.length - 1];
  if (!lastContext) {
    return;
  }

  const rollback = ensureRollbackState(lastContext);
  if (rollback.isRestoring) {
    return;
  }

  const dialogueHistory = truncateDialogueHistoryToCursor(lastContext);

  if (rollback.currentIndex < rollback.timeline.length - 1) {
    rollback.timeline = rollback.timeline.slice(0, rollback.currentIndex + 1);
  }

  // Each successful checkpoint-creating line entry is a distinct occurrence,
  // even when it revisits the same authored line and policy back-to-back.
  rollback.timeline.push(createRollbackCheckpoint(payload));
  rollback.currentIndex = rollback.timeline.length - 1;
  if (dialogueHistory) {
    dialogueHistory.checkpointLengths = dialogueHistory.checkpointLengths.slice(
      0,
      rollback.currentIndex,
    );
    dialogueHistory.checkpointLengths.push(dialogueHistory.currentLength);
  }
};

export const selectRollbackCursor = ({ state }) => {
  const lastContext = state.contexts?.[state.contexts.length - 1];
  const rollback = lastContext?.rollback;
  if (
    !Array.isArray(rollback?.timeline) ||
    typeof rollback.currentIndex !== "number"
  ) {
    return null;
  }

  return {
    checkpointIndex: rollback.currentIndex,
    checkpoint: rollback.timeline[rollback.currentIndex] ?? null,
  };
};

export const markRollbackCheckpointTransient = ({ state }, payload = {}) => {
  const { checkpointIndex, checkpointIdentity, sectionId, lineId } = payload;
  const lastContext = state.contexts?.[state.contexts.length - 1];
  const rollback = lastContext?.rollback;
  if (
    !Number.isInteger(checkpointIndex) ||
    !Array.isArray(rollback?.timeline) ||
    typeof rollback.currentIndex !== "number"
  ) {
    return state;
  }

  const checkpoint = rollback.timeline[checkpointIndex];
  const checkpointOriginal = isDraft(checkpoint)
    ? original(checkpoint)
    : checkpoint;
  if (
    checkpointOriginal !== checkpointIdentity ||
    checkpoint?.sectionId !== sectionId ||
    checkpoint?.lineId !== lineId
  ) {
    return state;
  }

  checkpoint.returnable = false;
  return state;
};

export const markSavedRollbackCheckpointTransient = (
  { state },
  payload = {},
) => {
  const { slotId, saveSlotIdentity, checkpointIndex, sectionId, lineId } =
    payload;
  const storageKey = toSlotStorageKey(slotId);
  const saveSlot = state.global.saveSlots?.[storageKey];
  const saveSlotOriginal = isDraft(saveSlot) ? original(saveSlot) : saveSlot;
  if (!saveSlot || saveSlotOriginal !== saveSlotIdentity) {
    return state;
  }

  const contexts = saveSlot.state?.contexts;
  const savedContext = Array.isArray(contexts) ? contexts.at(-1) : null;
  const rollback = savedContext?.rollback;
  const checkpoint = rollback?.timeline?.[checkpointIndex];
  if (
    !Number.isInteger(checkpointIndex) ||
    rollback?.currentIndex !== checkpointIndex ||
    savedContext?.pointers?.read?.sectionId !== sectionId ||
    savedContext?.pointers?.read?.lineId !== lineId ||
    checkpoint?.sectionId !== sectionId ||
    checkpoint?.lineId !== lineId
  ) {
    return state;
  }

  checkpoint.returnable = false;
  state.global.pendingEffects.push({
    name: "saveSlots",
    payload: {
      saveSlots: { ...state.global.saveSlots },
    },
  });
  return state;
};

const getCurrentRollbackCheckpoint = (state, rollbackActionBatchStack) => {
  const lastContext = state.contexts?.[state.contexts.length - 1];
  const rollback = lastContext?.rollback;

  if (
    !rollback ||
    rollback.isRestoring ||
    !Array.isArray(rollback.timeline) ||
    typeof rollback.currentIndex !== "number"
  ) {
    return null;
  }

  const activeBatch = rollbackActionBatchStack?.at(-1);
  const checkpointIndex =
    typeof activeBatch?.checkpointIndex === "number"
      ? activeBatch.checkpointIndex
      : rollback.currentIndex;

  if (checkpointIndex < 0 || checkpointIndex >= rollback.timeline.length) {
    return null;
  }

  if (
    typeof activeBatch?.checkpointIndex !== "number" &&
    checkpointIndex < rollback.timeline.length - 1
  ) {
    rollback.timeline = rollback.timeline.slice(0, checkpointIndex + 1);
    const dialogueHistory = truncateDialogueHistoryToCursor(lastContext);
    if (dialogueHistory) {
      dialogueHistory.checkpointLengths =
        dialogueHistory.checkpointLengths.slice(0, checkpointIndex + 1);
    }
  }

  return rollback.timeline[checkpointIndex] ?? null;
};

export const beginRollbackActionBatch = (
  { state, rollbackActionBatchStack, playbackOwnership },
  payload = {},
) => {
  const source =
    payload?.source === ROLLBACK_ACTION_SOURCE_LINE
      ? ROLLBACK_ACTION_SOURCE_LINE
      : ROLLBACK_ACTION_SOURCE_INTERACTION;
  const lastContext = state.contexts?.[state.contexts.length - 1];
  const rollback = lastContext?.rollback;
  if (
    !rollback ||
    rollback.isRestoring ||
    !Array.isArray(rollback.timeline) ||
    typeof rollback.currentIndex !== "number" ||
    rollback.currentIndex < 0 ||
    rollback.currentIndex >= rollback.timeline.length
  ) {
    rollbackActionBatchStack.push({ checkpointIndex: null, source });
    return state;
  }

  if (rollback.currentIndex < rollback.timeline.length - 1) {
    rollback.timeline = rollback.timeline.slice(0, rollback.currentIndex + 1);
    const dialogueHistory = truncateDialogueHistoryToCursor(lastContext);
    if (dialogueHistory) {
      dialogueHistory.checkpointLengths =
        dialogueHistory.checkpointLengths.slice(0, rollback.currentIndex + 1);
    }
  }

  const pointer = lastContext?.pointers?.read;
  const lineEntryId = playbackOwnership?.lineEntryId;
  const hasTrackedLineEntryCheckpoint =
    source === ROLLBACK_ACTION_SOURCE_LINE &&
    (playbackOwnership?.rollbackCheckpointLineEntryId === undefined
      ? rollback.timeline[rollback.currentIndex]?.sectionId ===
          pointer?.sectionId &&
        rollback.timeline[rollback.currentIndex]?.lineId === pointer?.lineId
      : playbackOwnership.rollbackCheckpointLineEntryId === lineEntryId);

  rollbackActionBatchStack.push({
    checkpointIndex: rollback.currentIndex,
    source,
    ...(source === ROLLBACK_ACTION_SOURCE_LINE
      ? {
          lineEntryId,
          sourcePointer: pointer
            ? { sectionId: pointer.sectionId, lineId: pointer.lineId }
            : null,
          hasTrackedLineEntryCheckpoint,
        }
      : {}),
  });
  return state;
};

export const endRollbackActionBatch = ({ state, rollbackActionBatchStack }) => {
  rollbackActionBatchStack.pop();
  return state;
};

export const ensureRandomReplayOccurrence = ({
  state,
  rollbackActionBatchStack,
  playbackOwnership,
}) => {
  const activeBatch = rollbackActionBatchStack?.at(-1);
  if (activeBatch?.source !== ROLLBACK_ACTION_SOURCE_LINE) {
    return state;
  }
  if (activeBatch.hasTrackedLineEntryCheckpoint) {
    return state;
  }
  const pointer = activeBatch.sourcePointer;
  if (!pointer) {
    return state;
  }

  appendRollbackCheckpoint(state, {
    sectionId: pointer.sectionId,
    lineId: pointer.lineId,
    returnable: false,
  });
  const lastContext = state.contexts?.at(-1);
  const rollback = lastContext.rollback;
  activeBatch.checkpointIndex = rollback.currentIndex;
  activeBatch.hasTrackedLineEntryCheckpoint = true;
  if (playbackOwnership?.lineEntryId === activeBatch.lineEntryId) {
    playbackOwnership.rollbackCheckpointLineEntryId = activeBatch.lineEntryId;
  }
  return state;
};

export const recordRandomOutcome = (
  { state, rollbackActionBatchStack },
  payload,
) => {
  const activeBatch = rollbackActionBatchStack?.at(-1);
  if (activeBatch?.source !== ROLLBACK_ACTION_SOURCE_LINE) {
    return state;
  }
  if (typeof payload?.path !== "string" || payload.path.length === 0) {
    throw new Error("random rollback outcome requires a structural path");
  }
  if (!Number.isSafeInteger(payload.ordinal) || payload.ordinal < 0) {
    throw new Error("random rollback outcome requires a non-negative ordinal");
  }
  const result = validateRandomResult(payload.result, payload.type);
  const checkpoint = getCurrentRollbackCheckpoint(
    state,
    rollbackActionBatchStack,
  );
  if (!checkpoint) {
    return state;
  }

  if (checkpoint.randomOutcomeVersion !== RANDOM_OUTCOME_VERSION) {
    checkpoint.randomOutcomeVersion = RANDOM_OUTCOME_VERSION;
    checkpoint.randomOutcomes = [];
  }
  if (
    checkpoint.randomOutcomes.some(
      ({ path, ordinal }) =>
        path === payload.path && ordinal === payload.ordinal,
    )
  ) {
    throw new Error(
      `duplicate random outcome identity in rollback occurrence: ${payload.path}#${payload.ordinal}`,
    );
  }
  checkpoint.randomOutcomes.push({
    path: payload.path,
    ordinal: payload.ordinal,
    type: payload.type,
    result,
  });
  return state;
};

const recordRollbackAction = (
  state,
  actionType,
  payload,
  rollbackActionBatchStack,
) => {
  const activeBatch = rollbackActionBatchStack?.at(-1);
  const source = activeBatch?.source ?? ROLLBACK_ACTION_SOURCE_INTERACTION;
  if (!shouldRecordRollbackActionType(actionType, source)) {
    return;
  }

  const checkpoint = getCurrentRollbackCheckpoint(
    state,
    rollbackActionBatchStack,
  );
  if (!checkpoint) {
    return;
  }

  if (!Array.isArray(checkpoint.executedActions)) {
    checkpoint.executedActions = [];
  }

  checkpoint.executedActions.push({
    type: actionType,
    payload: cloneStateValue(payload),
  });
};

const applyRollbackCheckpointUpdateVariable = (state, payload) => {
  const lastContext = state.contexts?.[state.contexts.length - 1];
  if (!lastContext) {
    return;
  }

  const operations = payload?.operations ?? [];
  for (const { variableId, op, value, roundTo } of operations) {
    const variableConfig = getOwnProperty(
      state.projectData.resources?.variables,
      variableId,
    );
    const scope = variableConfig?.scope;
    const type = variableConfig?.type;

    if (isComputedVariableConfig(variableConfig)) {
      throw new Error(`Cannot update computed variable: ${variableId}`);
    }
    if (variableConfig?.readonly === true) {
      throw new Error(`Cannot update readonly variable: ${variableId}`);
    }

    validateVariableScope(scope, variableId);
    validateVariableOperation(type, op, variableId);
    validateVariableOperationValue(type, op, value, variableId, { roundTo });

    if (scope === "context") {
      lastContext.variables[variableId] = applyVariableOperation(
        lastContext.variables[variableId],
        op,
        value,
        { roundTo },
      );
    }
  }
};

const replayRecordedRollbackActions = (state, checkpoint) => {
  if (!Array.isArray(checkpoint?.executedActions)) {
    return;
  }

  checkpoint.executedActions.forEach(({ type, payload }) => {
    replayRecordedRollbackAction(state, type, payload);
  });
};

const replayRollbackLineActions = (state, payload) => {
  const { sectionId, lineId } = payload;
  const section = selectSection({ state }, { sectionId });
  const line = section?.lines?.find((item) => item.id === lineId);
  const actions = line?.actions;

  if (!actions) {
    return;
  }

  replayRollbackActionEntries(
    state,
    actions,
    { checkpoint: payload, bindings: {}, randomOutcomeOrdinals: new Map() },
    [],
  );
};

const restoreRollbackCheckpoint = (state, checkpointIndex) => {
  const lastContext = state.contexts?.[state.contexts.length - 1];
  if (!lastContext) {
    return state;
  }

  const rollback = ensureRollbackState(lastContext);
  const checkpoint = rollback.timeline[checkpointIndex];
  if (!checkpoint) {
    return state;
  }

  if (state.global.autoMode) {
    stopAutoMode({ state });
  }
  if (state.global.skipMode) {
    stopSkipMode({ state });
  }

  state.global.pendingEffects.push({
    name: "clearNextLineConfigTimer",
  });

  rollback.isRestoring = true;
  rollback.currentIndex = checkpointIndex;

  try {
    lastContext.variables = getRollbackContextVariableDefaults(
      state.projectData,
    );
    if (lastContext.kind === "sceneReplay") {
      applySceneReplayInitialVariables(state, lastContext);
      lastContext.sceneReplay.finishOnNextAdvance = false;
      lastContext.sceneReplay.exitOnLineCompleted = false;
    }
    delete lastContext.runtime;
    state.global.dialogueUIHidden = false;
    delete state.global.isDialogueHistoryShowing;
    state.global.nextLineConfig = cloneStateValue(DEFAULT_NEXT_LINE_CONFIG);
    state.global.overlayStack = [];
    clearConfirmDialog(state);
    clearFormDrafts(state);
    state.global.isLineCompleted = true;

    const replayStartIndex = rollback.replayStartIndex ?? 0;
    for (let i = replayStartIndex; i <= checkpointIndex; i++) {
      if (i > replayStartIndex) {
        resetNextLineConfigIfSingleLine(state);
      }
      replayRollbackLineActions(state, rollback.timeline[i]);
      replayRecordedRollbackActions(state, rollback.timeline[i]);
    }

    const pointers = ensureReadPointerState(lastContext);
    pointers.read = {
      sectionId: checkpoint.sectionId,
      lineId: checkpoint.lineId,
    };
    const dialogueHistory = getDialogueHistoryState(lastContext);
    if (dialogueHistory) {
      dialogueHistory.currentLength = Math.min(
        dialogueHistory.checkpointLengths[checkpointIndex] ?? 0,
        dialogueHistory.entries.length,
      );
    }
    if (lastContext.kind === "sceneReplay") {
      lastContext.sceneReplay.entryId = nextSceneReplayEntryId(state);
    }

    // Rollback suppresses a restored line's authored timer, except on a
    // no-click line, where that timer is the only way forward.
    if (
      !isReaderAdvanceAllowed(state) &&
      state.global.nextLineConfig?.auto?.enabled === true
    ) {
      state.global.pendingEffects.push({
        name: "nextLineConfigTimer",
        payload: { delay: state.global.nextLineConfig.auto.delay },
      });
    }

    state.global.pendingEffects = state.global.pendingEffects.filter(
      (effect) => effect?.name !== "render",
    );

    state.global.pendingEffects.push({
      name: "render",
    });
  } finally {
    rollback.isRestoring = false;
  }

  return state;
};

export const createInitialState = (payload) => {
  const { projectData } = payload;
  const initialAudioCommandId = payload.initialAudioCommandId ?? 0;
  if (
    !Number.isSafeInteger(initialAudioCommandId) ||
    initialAudioCommandId < 0
  ) {
    throw new Error("Internal initial audio command counter is invalid");
  }
  const global = payload.global ?? {};
  const {
    saveSlots = {},
    variables: loadedGlobalVariables = {},
    runtime: loadedGlobalRuntime = {},
    accountViewedRegistry: loadedAccountViewedRegistry = {},
    accountReplayRegistry: loadedAccountReplayRegistry = {},
    localizationPackages = [{ l10nId: null, language: null }],
  } = global;

  assertUniqueStoryIds(projectData);
  validateImageGalleryConfig(projectData);
  validateMusicRoomConfig(projectData);
  validateSceneReplayConfig(projectData);
  validateComputedVariableConfigs(projectData?.resources?.variables ?? {});

  const initialSceneId = projectData.story.initialSceneId;
  const initialScene = getOwnProperty(projectData.story.scenes, initialSceneId);
  const initialSectionId = initialScene.initialSectionId;
  const initialSection = getOwnProperty(
    initialScene.sections,
    initialSectionId,
  );

  const initialPointer = {
    sceneId: initialSceneId,
    sectionId: initialSectionId,
    lineId: initialSection.initialLineId ?? initialSection.lines[0].id,
  };

  // Get default variables from project data
  const { globalVariablesDefaultValues } =
    getDefaultVariablesFromProjectData(projectData);

  // Merge with loaded global variables from persisted browser storage (if provided)
  const globalVariables = {
    ...globalVariablesDefaultValues,
    ...filterStoredVariables(
      loadedGlobalVariables,
      projectData.resources?.variables ?? {},
      {
        allowedScopes: ["device", "account"],
        preserveUnknown: true,
      },
    ),
  };

  const state = {
    projectData,
    global: {
      pendingEffects: [],
      confirmDialog: null,
      formDrafts: {},
      accountViewedRegistry: normalizeLoadedViewedRegistry(
        loadedAccountViewedRegistry,
        "accountViewedRegistry",
      ),
      accountReplayRegistry: normalizeLoadedReplayRegistry(
        loadedAccountReplayRegistry,
      ),
      nextLineConfig: createDefaultNextLineConfig(),
      imageGalleryNavigation: createDefaultImageGalleryNavigation(),
      sceneReplayNavigation: createDefaultSceneReplayNavigation(),
      sceneReplayEntryId: 0,
      audioCommandId: initialAudioCommandId,
      musicRoomPlayer: createDefaultMusicRoomPlayer(),
      saveSlots: normalizeStoredSaveSlots(saveSlots),
      localizationPackages: cloneStateValue(localizationPackages),
      overlayStack: [],
      variables: globalVariables,
      ...createInitialGlobalRuntimeState({
        projectData,
        loadedGlobalRuntime,
      }),
    },
    contexts: [
      createDefaultContextState({ pointer: initialPointer, projectData }),
    ],
  };
  return state;
};

/**************************
 * Selectors
 *************************/
export const selectOverlayStack = ({ state }) => {
  return state.global.overlayStack || [];
};

export const selectPendingEffects = ({ state }) => {
  return state.global.pendingEffects;
};

export const selectSkipMode = ({ state }) => {
  return state.global.skipMode;
};

export const selectAutoMode = ({ state }) => {
  return state.global.autoMode;
};

export const selectDialogueUIHidden = ({ state }) => {
  return state.global.dialogueUIHidden;
};

const dialogueHistoryProjectionCaches = new WeakMap();
const MAX_HISTORY_CACHED_SECTIONS = 8;

export const selectDialogueHistory = ({ state }) => {
  const contexts = Array.isArray(state.contexts) ? state.contexts : [];
  const lastContext = contexts[contexts.length - 1];
  if (!lastContext) {
    return [];
  }

  let historyPointers;
  const hasDurableHistory =
    isRecord(lastContext.dialogueHistory) &&
    Array.isArray(lastContext.dialogueHistory.entries) &&
    Number.isInteger(lastContext.dialogueHistory.currentLength);
  if (hasDurableHistory) {
    historyPointers = lastContext.dialogueHistory.entries.slice(
      0,
      lastContext.dialogueHistory.currentLength,
    );
  } else {
    // Compatibility for direct selector consumers and pre-history state.
    const { sectionId, lineId } = lastContext.pointers.read;
    const section = selectSection({ state }, { sectionId });
    if (!section?.lines || !Array.isArray(section.lines)) {
      return [];
    }
    const currentLineIndex = findSectionLineIndex(section.lines, lineId);
    historyPointers = section.lines
      .slice(0, currentLineIndex + 1)
      .map((line) => ({ sectionId, lineId: line.id }));
  }

  const historyContent = [];
  const variables = selectVariablesWithComputedValues({
    variables: {
      ...(state.global?.variables ?? {}),
      ...(getCurrentContext(state)?.variables ?? {}),
    },
    runtime: selectRuntimeFromState(state),
    variableConfigs: state.projectData.resources?.variables ?? {},
    eager: false,
  });

  const projectData = isDraft(state.projectData)
    ? current(state.projectData)
    : state.projectData;
  let sectionProjectionCaches = Object.isFrozen(projectData)
    ? dialogueHistoryProjectionCaches.get(projectData)
    : undefined;
  if (!sectionProjectionCaches) {
    sectionProjectionCaches = new Map();
    if (Object.isFrozen(projectData)) {
      dialogueHistoryProjectionCaches.set(projectData, sectionProjectionCaches);
    }
  }
  // A history traversal can revisit more sections than we retain between
  // calls. Keep its projections alive until this query finishes, including
  // retained sections that the LRU might evict before their first visit.
  const invocationProjectionCaches = new Map(sectionProjectionCaches);
  const getHistoryLineProjection = (pointer) => {
    let cache = invocationProjectionCaches.get(pointer.sectionId);
    if (!cache) {
      const { section } = findSectionInProjectData(
        projectData,
        pointer.sectionId,
      );
      const lines = Array.isArray(section?.lines) ? section.lines : [];
      cache = {
        lines,
        projections: new Map(),
        nextLineIndex: 0,
        presentationState: {},
      };
      invocationProjectionCaches.set(pointer.sectionId, cache);
    }
    sectionProjectionCaches.delete(pointer.sectionId);
    sectionProjectionCaches.set(pointer.sectionId, cache);
    if (sectionProjectionCaches.size > MAX_HISTORY_CACHED_SECTIONS) {
      sectionProjectionCaches.delete(
        sectionProjectionCaches.keys().next().value,
      );
    }

    if (cache.projections.has(pointer.lineId)) {
      return cache.projections.get(pointer.lineId);
    }
    const targetLineIndex = findSectionLineIndex(cache.lines, pointer.lineId);
    if (targetLineIndex < 0) return null;
    const targetLineActions = cache.lines[targetLineIndex].actions || {};
    if (!targetLineActions.dialogue) {
      cache.projections.set(pointer.lineId, null);
      return null;
    }

    while (cache.nextLineIndex <= targetLineIndex) {
      const line = cache.lines[cache.nextLineIndex];
      const lineActions =
        cache.nextLineIndex === targetLineIndex
          ? targetLineActions
          : line.actions || {};
      cache.presentationState = constructPresentationState(
        [cache.presentationState, lineActions],
        {
          resources: projectData.resources,
        },
      );
      const dialogueState = cache.presentationState.dialogue || {};
      // Retain only history data per line. Keeping every full presentation
      // would also retain growing NVL pages, visuals, and audio snapshots.
      cache.projections.set(
        line.id,
        lineActions.dialogue
          ? {
              line,
              lineActions,
              dialogueState: {
                characterId: dialogueState.characterId,
                character: dialogueState.character,
                ...(lineActions.dialogue.append === true
                  ? { content: dialogueState.content }
                  : {}),
              },
            }
          : null,
      );
      cache.nextLineIndex += 1;
    }

    return cache.projections.get(pointer.lineId) ?? null;
  };

  for (const pointer of historyPointers) {
    if (!isDialogueHistoryPointer(pointer)) {
      continue;
    }
    const projection = getHistoryLineProjection(pointer);
    if (!projection) {
      continue;
    }
    const { line, lineActions, dialogueState } = projection;
    if (!lineActions.dialogue) {
      continue;
    }

    const characterName = resolveCharacterDisplayName({
      characterId: dialogueState.characterId,
      character: dialogueState.character,
      characters: state.projectData.resources?.characters ?? {},
      variables,
    });

    const historyEntry = createDialogueHistoryEntry({
      sectionId: pointer.sectionId,
      lineId: line.id,
      content:
        lineActions.dialogue.append === true
          ? dialogueState.content
          : lineActions.dialogue.content,
      dialogueState,
      characterName,
    });

    const previousHistoryEntry = historyContent[historyContent.length - 1];
    if (
      (hasDurableHistory
        ? pointer.appendToPrevious === true
        : lineActions.dialogue.append === true) &&
      previousHistoryEntry?.sectionId === pointer.sectionId
    ) {
      historyContent[historyContent.length - 1] = {
        ...historyContent[historyContent.length - 1],
        content: historyEntry.content,
        text: historyEntry.text,
        characterId: historyEntry.characterId,
        character: historyEntry.character,
        characterName: historyEntry.characterName,
      };
      continue;
    }

    historyContent.push(historyEntry);
  }

  return historyContent;
};

const patchSavedDialogueHistory = (
  state,
  savedCheckpointOccurrences,
  dialogueHistory,
) => {
  let patchedSaveSlot = false;

  for (const occurrence of savedCheckpointOccurrences ?? []) {
    const { slotId, saveSlotIdentity, sectionId, lineId } = occurrence;
    const saveSlot = state.global.saveSlots?.[toSlotStorageKey(slotId)];
    const saveSlotOriginal = isDraft(saveSlot) ? original(saveSlot) : saveSlot;
    const savedContext = saveSlot?.state?.contexts?.at(-1);
    if (
      !saveSlot ||
      saveSlotOriginal !== saveSlotIdentity ||
      savedContext?.pointers?.read?.sectionId !== sectionId ||
      savedContext?.pointers?.read?.lineId !== lineId
    ) {
      continue;
    }

    savedContext.dialogueHistory = cloneStateValue(dialogueHistory);
    patchedSaveSlot = true;
  }

  if (patchedSaveSlot) {
    state.global.pendingEffects.push({
      name: "saveSlots",
      payload: {
        saveSlots: { ...state.global.saveSlots },
      },
    });
  }
};

export const recordCurrentDialogueHistory = ({ state }, payload = {}) => {
  const context = getCurrentContext(state);
  const pointer = context?.pointers?.read;
  const line = selectCurrentLine({ state });
  if (!context || !isRecord(line?.actions?.dialogue)) {
    return state;
  }

  const rollback = ensureRollbackState(context);
  const checkpoint = rollback.timeline?.[rollback.currentIndex];
  const checkpointMatchesPointer =
    checkpoint?.sectionId === pointer?.sectionId &&
    checkpoint?.lineId === pointer?.lineId;
  const existingDialogueHistory = getDialogueHistoryState(context);
  const checkpointHistoryLength =
    existingDialogueHistory?.checkpointLengths?.[rollback.currentIndex];
  const previousCheckpointHistoryLength =
    rollback.currentIndex > 0
      ? (existingDialogueHistory?.checkpointLengths?.[
          rollback.currentIndex - 1
        ] ?? 0)
      : 0;
  const lastHistoryEntry =
    existingDialogueHistory?.entries?.[
      existingDialogueHistory.currentLength - 1
    ];
  if (
    payload.reuseExistingOccurrence === true &&
    lastHistoryEntry?.sectionId === pointer.sectionId &&
    lastHistoryEntry?.lineId === pointer.lineId
  ) {
    return state;
  }
  if (
    payload.forceNewOccurrence !== true &&
    checkpointMatchesPointer &&
    existingDialogueHistory &&
    checkpointHistoryLength === existingDialogueHistory.currentLength &&
    checkpointHistoryLength > previousCheckpointHistoryLength &&
    lastHistoryEntry?.sectionId === pointer.sectionId &&
    lastHistoryEntry?.lineId === pointer.lineId
  ) {
    return state;
  }

  const dialogueHistory = ensureDialogueHistoryState(context);
  if (dialogueHistory.currentLength < dialogueHistory.entries.length) {
    dialogueHistory.entries = dialogueHistory.entries.slice(
      0,
      dialogueHistory.currentLength,
    );
  }
  const appendToPrevious =
    line.actions.dialogue.append === true &&
    payload.appendToPrevious === true &&
    isForwardDialogueHistoryContinuation(
      state.projectData,
      lastHistoryEntry,
      pointer,
    );
  dialogueHistory.entries.push({
    sectionId: pointer.sectionId,
    lineId: pointer.lineId,
    ...(appendToPrevious ? { appendToPrevious: true } : {}),
  });
  dialogueHistory.currentLength = dialogueHistory.entries.length;

  if (checkpointMatchesPointer) {
    while (
      dialogueHistory.checkpointLengths.length < rollback.timeline.length
    ) {
      dialogueHistory.checkpointLengths.push(
        dialogueHistory.checkpointLengths.at(-1) ?? 0,
      );
    }
    dialogueHistory.checkpointLengths[rollback.currentIndex] =
      dialogueHistory.currentLength;
  }

  patchSavedDialogueHistory(
    state,
    payload.savedCheckpointOccurrences,
    dialogueHistory,
  );
  return state;
};

export const selectConfirmDialog = ({ state }) => {
  return state.global.confirmDialog ?? null;
};

export const selectActiveForm = ({ state }, { pointer } = {}) => {
  const activePointer = pointer ?? selectCurrentPointer({ state })?.pointer;
  const presentationState = selectPresentationStateForPointer({
    state,
    pointer: activePointer,
  });

  return buildFormTemplateData({
    state,
    form: presentationState.form,
    pointer: activePointer,
  });
};

export const selectIsFormVisible = ({ state }, { pointer } = {}) => {
  return !!selectActiveForm({ state }, { pointer });
};

export const selectActiveInteraction = ({ state }, { pointer } = {}) => {
  const activeForm = selectActiveForm({ state }, { pointer });
  if (activeForm) {
    return {
      source: FORM_INTERACTION_SOURCE,
      formId: activeForm.id,
      formKey: activeForm.key,
    };
  }

  const choiceResourceId = selectVisibleChoiceResourceId({ state, pointer });
  if (choiceResourceId) {
    return {
      source: CHOICE_INTERACTION_SOURCE,
      resourceId: choiceResourceId,
    };
  }

  return null;
};

const selectIsLineSeenInRegistry = ({ state, registry }, payload) => {
  const { sectionId, lineId } = payload;
  const sections = Array.isArray(registry?.sections) ? registry.sections : [];
  const section = sections.find((section) => section.sectionId === sectionId);

  if (!section) {
    return false;
  }

  // If section.lastLineId is undefined, it means the entire section is viewed
  if (section.lastLineId === undefined) {
    return true;
  }

  // If lineId is not provided, check if section exists (which it does at this point)
  if (lineId === undefined) {
    return true;
  }

  // If both section.lastLineId and lineId are present, compare them
  // Use selectSection to get the section data
  const foundSection = selectSection({ state }, { sectionId });

  if (
    !foundSection ||
    !foundSection.lines ||
    !Array.isArray(foundSection.lines)
  ) {
    // If we can't find the section or lines, fallback to equality only.
    return section.lastLineId === lineId;
  }

  // Find indices of both lines in the lines array
  const lastLineIndex = findSectionLineIndex(
    foundSection.lines,
    section.lastLineId,
  );
  const currentLineIndex = findSectionLineIndex(foundSection.lines, lineId);

  // If we can't find either line in the array, fallback to simple comparison
  if (lastLineIndex === -1 || currentLineIndex === -1) {
    return section.lastLineId === lineId;
  }

  // Line is viewed if its index is at or before the last viewed line index
  return currentLineIndex <= lastLineIndex;
};

const selectIsResourceSeenInRegistry = ({ registry }, payload) => {
  const { resourceId } = payload;
  const resources = Array.isArray(registry?.resources)
    ? registry.resources
    : [];
  const resource = resources.find(
    (resource) => resource.resourceId === resourceId,
  );

  return !!resource;
};

export const selectIsLineAccountViewed = ({ state }, payload) => {
  return selectIsLineSeenInRegistry(
    { state, registry: state.global.accountViewedRegistry },
    payload,
  );
};

export const selectIsResourceAccountViewed = ({ state }, payload) => {
  return selectIsResourceSeenInRegistry(
    { registry: state.global.accountViewedRegistry },
    payload,
  );
};

const isImageGalleryVariantLocked = (state, variant) =>
  !selectIsResourceSeenInRegistry(
    { registry: state.global.accountViewedRegistry },
    { resourceId: variant.imageId },
  );

const getImageGalleryPageCount = (gallery) =>
  gallery.groups.length === 0
    ? 0
    : Math.ceil(gallery.groups.length / gallery.pageSize);

const getEffectiveImageGalleryPageIndex = (gallery, navigation) => {
  const pageCount = getImageGalleryPageCount(gallery);
  if (pageCount === 0) {
    return 0;
  }

  const requestedPageIndex = Number.isInteger(navigation?.pageIndex)
    ? navigation.pageIndex
    : 0;
  return Math.min(Math.max(requestedPageIndex, 0), pageCount - 1);
};

const findUnlockedImageGalleryVariant = (
  state,
  variants,
  startIndex,
  offset,
) => {
  for (
    let index = startIndex + offset;
    index >= 0 && index < variants.length;
    index += offset
  ) {
    if (!isImageGalleryVariantLocked(state, variants[index])) {
      return variants[index];
    }
  }
  return undefined;
};

export const selectImageGalleryConfig = ({ state }) => {
  const gallery = state.projectData?.resources?.imageGallery;
  return gallery === undefined ? undefined : cloneStateValue(gallery);
};

export const selectImageGallery = ({ state }) => {
  const gallery = state.projectData?.resources?.imageGallery;
  if (gallery === undefined) {
    return null;
  }

  const navigation =
    state.global.imageGalleryNavigation ??
    createDefaultImageGalleryNavigation();
  const pageCount = getImageGalleryPageCount(gallery);
  const pageIndex = getEffectiveImageGalleryPageIndex(gallery, navigation);
  const pageStart = pageIndex * gallery.pageSize;
  const pageGroups = gallery.groups
    .slice(pageStart, pageStart + gallery.pageSize)
    .map((group) => ({
      groupId: group.id,
      locked: isImageGalleryVariantLocked(state, group.variants[0]),
      variants: group.variants.map((variant) => ({
        variantId: variant.id,
        imageId: variant.imageId,
        locked: isImageGalleryVariantLocked(state, variant),
      })),
    }));

  let selection = null;
  if (
    typeof navigation.groupId === "string" &&
    typeof navigation.variantId === "string"
  ) {
    const groupIndex = gallery.groups.findIndex(
      (group) => group.id === navigation.groupId,
    );
    const group = gallery.groups[groupIndex];
    const variantIndex = group?.variants.findIndex(
      (variant) => variant.id === navigation.variantId,
    );
    const variant =
      variantIndex === undefined || variantIndex < 0
        ? undefined
        : group.variants[variantIndex];
    const selectedPageIndex =
      groupIndex < 0 ? -1 : Math.floor(groupIndex / gallery.pageSize);

    if (
      variant &&
      selectedPageIndex === pageIndex &&
      !isImageGalleryVariantLocked(state, variant)
    ) {
      selection = {
        groupId: group.id,
        variantId: variant.id,
        imageId: variant.imageId,
        canMoveToPreviousVariant:
          findUnlockedImageGalleryVariant(
            state,
            group.variants,
            variantIndex,
            -1,
          ) !== undefined,
        canMoveToNextVariant:
          findUnlockedImageGalleryVariant(
            state,
            group.variants,
            variantIndex,
            1,
          ) !== undefined,
      };
    }
  }

  return {
    pageGroups,
    selection,
    pagination: {
      pageIndex,
      pageCount,
      canMoveToPreviousPage: pageIndex > 0,
      canMoveToNextPage: pageIndex + 1 < pageCount,
    },
  };
};

const isMusicRoomTrackLocked = (state, track) =>
  !selectIsResourceSeenInRegistry(
    { registry: state.global.accountViewedRegistry },
    { resourceId: track.soundId },
  );

const getMusicRoomPageCount = (musicRoom) =>
  musicRoom.tracks.length === 0
    ? 0
    : Math.ceil(musicRoom.tracks.length / musicRoom.pageSize);

const getEffectiveMusicRoomPageIndex = (musicRoom, player) => {
  const pageCount = getMusicRoomPageCount(musicRoom);
  if (pageCount === 0) {
    return 0;
  }
  const requestedPageIndex = Number.isInteger(player?.pageIndex)
    ? player.pageIndex
    : 0;
  return Math.min(Math.max(requestedPageIndex, 0), pageCount - 1);
};

const findUnlockedMusicRoomTrack = (state, tracks, startIndex, offset) => {
  for (
    let index = startIndex + offset;
    index >= 0 && index < tracks.length;
    index += offset
  ) {
    if (!isMusicRoomTrackLocked(state, tracks[index])) {
      return tracks[index];
    }
  }
  return undefined;
};

const projectMusicRoomTrackMetadata = (track) => ({
  trackId: track.id,
  soundId: track.soundId,
  title: track.title,
  artist: track.artist ?? null,
  album: track.album ?? null,
  description: track.description ?? null,
  coverImageId: track.coverImageId ?? null,
});

const projectMusicRoomTrack = (state, track) => ({
  ...projectMusicRoomTrackMetadata(track),
  locked: isMusicRoomTrackLocked(state, track),
});

const formatMusicRoomTime = (milliseconds) => {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes}:${String(seconds).padStart(2, "0")}`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(
    seconds,
  ).padStart(2, "0")}`;
};

export const selectMusicRoomConfig = ({ state }) => {
  const musicRoom = state.projectData?.resources?.musicRoom;
  return musicRoom === undefined ? undefined : cloneStateValue(musicRoom);
};

export const selectMusicRoom = ({ state }) => {
  const musicRoom = state.projectData?.resources?.musicRoom;
  if (musicRoom === undefined) {
    return null;
  }

  const player = state.global.musicRoomPlayer ?? createDefaultMusicRoomPlayer();
  const pageCount = getMusicRoomPageCount(musicRoom);
  const pageIndex = getEffectiveMusicRoomPageIndex(musicRoom, player);
  const pageStart = pageIndex * musicRoom.pageSize;
  const pageTracks = musicRoom.tracks
    .slice(pageStart, pageStart + musicRoom.pageSize)
    .map((track) => projectMusicRoomTrack(state, track));

  const selectedTrackIndex = musicRoom.tracks.findIndex(
    (track) => track.id === player.trackId,
  );
  const selectedTrack = musicRoom.tracks[selectedTrackIndex];
  const selection = selectedTrack
    ? {
        ...projectMusicRoomTrackMetadata(selectedTrack),
        canPlayPreviousTrack:
          findUnlockedMusicRoomTrack(
            state,
            musicRoom.tracks,
            selectedTrackIndex,
            -1,
          ) !== undefined,
        canPlayNextTrack:
          findUnlockedMusicRoomTrack(
            state,
            musicRoom.tracks,
            selectedTrackIndex,
            1,
          ) !== undefined,
      }
    : null;

  return {
    pageTracks,
    selection,
    playback: selection
      ? {
          status: player.status,
          readiness: player.readiness,
          positionMs: player.positionMs,
          durationMs: player.durationMs,
          positionText: formatMusicRoomTime(player.positionMs),
          durationText:
            player.durationMs === null
              ? null
              : formatMusicRoomTime(player.durationMs),
          canPlay: player.status !== "playing",
          canPause: player.status === "playing",
          canSeek: player.readiness === "ready" && player.durationMs !== null,
        }
      : null,
    pagination: {
      pageIndex,
      pageCount,
      canMoveToPreviousPage: pageIndex > 0,
      canMoveToNextPage: pageIndex + 1 < pageCount,
    },
  };
};

const getSceneReplayPageCount = (sceneReplay) =>
  sceneReplay.replays.length === 0
    ? 0
    : Math.ceil(sceneReplay.replays.length / sceneReplay.pageSize);

const getEffectiveSceneReplayPageIndex = (sceneReplay, navigation) => {
  const pageCount = getSceneReplayPageCount(sceneReplay);
  if (pageCount === 0) {
    return 0;
  }
  const requestedPageIndex = Number.isInteger(navigation?.pageIndex)
    ? navigation.pageIndex
    : 0;
  return Math.min(Math.max(requestedPageIndex, 0), pageCount - 1);
};

export const selectSceneReplayConfig = ({ state }) => {
  const sceneReplay = state.projectData?.resources?.sceneReplay;
  return sceneReplay === undefined ? undefined : cloneStateValue(sceneReplay);
};

export const selectIsSceneReplayActive = ({ state }) =>
  getActiveSceneReplayContext(state) !== null;

export const selectActiveSceneReplayEntry = ({ state }) => {
  const activeContext = getActiveSceneReplayContext(state);
  if (!activeContext) {
    return null;
  }
  return {
    sceneId: activeContext.sceneReplay.sceneId,
    entryId: activeContext.sceneReplay.entryId,
  };
};

const isSceneReplayUnlocked = (state, sceneId) =>
  state.global.accountReplayRegistry?.sceneIds?.includes(sceneId) === true;

export const selectSceneReplay = ({ state }) => {
  const sceneReplay = state.projectData?.resources?.sceneReplay;
  if (sceneReplay === undefined) {
    return null;
  }

  const navigation =
    state.global.sceneReplayNavigation ?? createDefaultSceneReplayNavigation();
  const pageCount = getSceneReplayPageCount(sceneReplay);
  const pageIndex = getEffectiveSceneReplayPageIndex(sceneReplay, navigation);
  const pageStart = pageIndex * sceneReplay.pageSize;
  const pageReplays = sceneReplay.replays
    .slice(pageStart, pageStart + sceneReplay.pageSize)
    .map((replay) => ({
      sceneId: replay.sceneId,
      title: replay.title,
      thumbnailImageId: replay.thumbnailImageId,
      locked: !isSceneReplayUnlocked(state, replay.sceneId),
    }));
  const activeContext = getActiveSceneReplayContext(state);

  return {
    isActive: activeContext !== null,
    activeSceneId: activeContext?.sceneReplay.sceneId ?? null,
    pageReplays,
    pagination: {
      pageIndex,
      pageCount,
      canMoveToPreviousPage: pageIndex > 0,
      canMoveToNextPage: pageIndex + 1 < pageCount,
    },
  };
};

export const selectNextLineConfig = ({ state }) => {
  return state.global.nextLineConfig;
};

const selectVisibleChoiceResourceId = ({
  state,
  pointer: targetPointer,
} = {}) => {
  const pointer = targetPointer ?? selectCurrentPointer({ state })?.pointer;
  if (!pointer) {
    return undefined;
  }

  const sectionId = pointer?.sectionId;
  const lineId = pointer?.lineId;
  const section = selectSection({ state }, { sectionId });
  const lines = section?.lines || [];
  const currentLineIndex = findSectionLineIndex(lines, lineId);

  if (currentLineIndex < 0) {
    return undefined;
  }

  // Only an animation-only choice carries a previous choice forward. Stop at
  // the first defining or clearing line instead of scanning the entire prefix.
  for (let index = currentLineIndex; index >= 0; index -= 1) {
    const actions = lines[index]?.actions;
    if (!actions || !Object.prototype.hasOwnProperty.call(actions, "choice")) {
      return undefined;
    }

    const choice = actions.choice;
    if (choice?.resourceId) {
      return choice.resourceId;
    }

    // `choice: { animations: ... }` should preserve the previous choice state,
    // while `choice: {}` explicitly clears it.
    if (!choice?.animations || actions.cleanAll) {
      return undefined;
    }
  }

  return undefined;
};

export const selectIsChoiceVisible = ({ state }) => {
  return !!selectVisibleChoiceResourceId({ state });
};

export const selectSystemState = ({ state }) => {
  return structuredClone(state);
};

// Internal render snapshots must not clone the story, rollback history, or saves.
const selectBgmResources = ({ state }) =>
  cloneStateValue({
    audioEffects: state.projectData?.resources?.audioEffects ?? {},
    sounds: state.projectData?.resources?.sounds ?? {},
  });

const selectBgmPlaybackContext = ({ state }) => {
  const runtime = selectRuntimeFromState(state);
  return {
    runtime,
    musicRoomPlayer: cloneStateValue(state.global.musicRoomPlayer),
    skipTransitionsAndAnimations:
      runtime.skipTransitionsAndAnimations === true ||
      shouldSettleCurrentLinePresentation(state),
  };
};

const selectSceneIdForSection = ({ state }, { sectionId }) =>
  findSectionInProjectData(state.projectData, sectionId).sceneId;

export const selectAchievements = ({ state }) => {
  return cloneStateValue(state.projectData.resources?.achievements ?? {});
};

export const selectAchievement = ({ state }, payload) => {
  const achievement = getOwnProperty(
    state.projectData.resources?.achievements,
    payload?.resourceId,
  );
  return achievement === undefined ? undefined : cloneStateValue(achievement);
};

export const selectSaveSlotMap = ({ state }) => {
  return state.global.saveSlots;
};

export const selectSaveSlot = ({ state }, payload) => {
  const slotId = payload?.slotId;
  const storageKey = toSlotStorageKey(slotId);
  return Object.prototype.hasOwnProperty.call(
    state.global.saveSlots ?? {},
    storageKey,
  )
    ? state.global.saveSlots[storageKey]
    : undefined;
};

export const selectLocalizationPackages = ({ state }) => {
  return cloneStateValue(state.global.localizationPackages);
};

export const selectRuntime = ({ state }) => {
  return selectRuntimeFromState(state);
};

export const selectRuntimeValue = ({ state }, payload) => {
  return selectRuntimeValueFromState(state, payload?.runtimeId);
};

export const selectAllVariables = ({ state }) => {
  const variables = {
    ...(state.global?.variables ?? {}),
    ...(getCurrentContext(state)?.variables ?? {}),
  };

  return selectVariablesWithComputedValues({
    variables,
    runtime: selectRuntimeFromState(state),
    variableConfigs: state.projectData.resources?.variables ?? {},
  });
};

/**
 * Selects the current read pointer from the last context
 * @param {Object} state - Current state object
 * @returns {Object} Current pointer object with currentPointerMode and pointer properties
 * @returns {string} returns.currentPointerMode - Always "read"
 * @returns {Object} returns.pointer - The active read pointer configuration
 */
export const selectCurrentPointer = ({ state }) => {
  const contexts = Array.isArray(state.contexts) ? state.contexts : [];
  const lastContext = contexts[contexts.length - 1];

  if (!lastContext) {
    return undefined;
  }

  return {
    currentPointerMode: "read",
    pointer: lastContext.pointers?.read,
  };
};

/**
 * Selects a section from the project data by sectionId
 * @param {Object} state - Current state object
 * @param {Object} initialState - Payload containing sectionId
 * @param {string} initialState.sectionId - The section ID to find
 * @returns {Object|undefined} The section object if found, undefined otherwise
 */
export const selectSection = ({ state }, payload) => {
  const { sectionId } = payload;
  return findSectionInProjectData(state.projectData, sectionId).section;
};

/**
 * Selects the current line from the project data based on the current pointer
 * @param {Object} state - Current state object
 * @returns {Object|undefined} The current line object if found, undefined otherwise
 */
export const selectCurrentLine = ({ state }) => {
  const currentPointerData = selectCurrentPointer({ state });

  if (!currentPointerData?.pointer) {
    return undefined;
  }

  const { sectionId, lineId } = currentPointerData.pointer;
  const section = selectSection({ state }, { sectionId });

  if (!section?.lines || !Array.isArray(section.lines)) {
    return undefined;
  }

  return section.lines[findSectionLineIndex(section.lines, lineId)];
};

export const selectPresentationState = ({ state }) => {
  return selectPresentationStateForPointer({
    state,
    pointer: selectCurrentPointer({ state }).pointer,
  });
};

const selectCurrentLineAutoForwardText = (state) => {
  const dialogue = selectCurrentLine({ state })?.actions?.dialogue;
  if (dialogue?.clear === true || !Array.isArray(dialogue?.content)) {
    return "";
  }

  const runtime = selectRuntimeFromState(state);
  const variables = selectVariablesWithComputedValues({
    variables: {
      ...(state.global?.variables ?? {}),
      ...(getCurrentContext(state)?.variables ?? {}),
    },
    runtime,
    variableConfigs: state.projectData.resources?.variables ?? {},
    eager: false,
  });
  return dialogue.content
    .map((item) => {
      const text = interpolateDialogueText(item?.text, { variables, runtime });
      return `${text ?? ""}`;
    })
    .join("");
};

export const selectAutoForwardTimerDelay = ({ state }) =>
  estimateAutoForwardDelay({
    text: selectCurrentLineAutoForwardText(state),
    baseDelay: selectRuntimeValueFromState(state, "autoForwardDelay"),
    speed: selectRuntimeValueFromState(state, "autoForwardSpeed"),
  });

export const selectPresentationChanges = ({ state }) => {
  const previousPresentationState = selectPreviousPresentationState({ state });
  const currentLine = selectCurrentLine({ state });
  const currentLineActions = currentLine?.actions ?? {};

  const presentationStateAfterLineActions = constructPresentationState(
    [previousPresentationState ?? {}, currentLineActions],
    {
      resources: state.projectData.resources,
    },
  );

  return diffPresentationState(
    previousPresentationState ?? {},
    presentationStateAfterLineActions ?? {},
  );
};

const buildSectionLineEntries = ({ state }, { sectionId }) => {
  const section = selectSection({ state }, { sectionId });
  if (!section?.lines) {
    return [];
  }

  const linesWithChanges = [];
  let previousPresentationState = {};

  for (const line of section.lines) {
    const currentLineActions = line.actions || {};

    const presentationStateAfterLineActions = constructPresentationState(
      [previousPresentationState, currentLineActions],
      {
        resources: state.projectData.resources,
      },
    );

    const changes = diffPresentationState(
      previousPresentationState,
      presentationStateAfterLineActions,
    );

    linesWithChanges.push({
      id: line.id,
      changes: changes,
      presentationState: presentationStateAfterLineActions,
    });

    previousPresentationState = normalizePersistentPresentationState(
      presentationStateAfterLineActions,
    );
  }

  return linesWithChanges;
};

export const selectSectionLineChanges = (
  { state },
  { sectionId, includePresentationState = false },
) => {
  const linesWithChanges = buildSectionLineEntries(
    { state },
    {
      sectionId,
    },
  );

  if (includePresentationState) {
    return {
      lines: linesWithChanges,
    };
  }

  return {
    lines: linesWithChanges.map(({ presentationState, ...line }) => line),
  };
};

export const selectPreviousPresentationState = ({ state }) => {
  const previous = selectPresentationStateForPointer(
    { state, pointer: selectCurrentPointer({ state }).pointer },
    -1,
  );
  return previous === null
    ? null
    : normalizePersistentPresentationState(previous);
};

/**
 * Selects the save slots to display on the current save/load pagination page.
 *
 * @param {Object} params - The selector parameters
 * @param {Object} params.state - The full application state
 * @param {Object} [options] - Configuration options
 * @param {number} [options.slotsPerPage=6] - Number of slots per page
 * @returns {Object} Object containing saveSlots array
 * @returns {Array<Object>} returns.saveSlots - Flat array of slot data for the current page
 *
 * @description
 * This selector calculates which save slots should be displayed on the current page
 * based on the current `saveLoadPagination` runtime value and slots per page configuration. It returns a
 * flat array of slots. The UI layer handles wrapping slots into rows using container
 * layout properties (width, gap, direction).
 *
 * Each slot object contains:
 * - slotId: The unique slot identifier (1, 2, 3, ...)
 * - savedAt: Timestamp when the save was created (if saved)
 * - image: Base64 thumbnail image (if saved)
 * - state: Saved game state data (if saved)
 *
 * @example
 * // Default 6 slots per page
 * // Page 1: slots 1-6, Page 2: slots 7-12, etc.
 * const { saveSlots } = selectSaveSlotPage({ state });
 * // Returns: [slot1, slot2, slot3, slot4, slot5, slot6]
 *
 * @example
 * // Custom 12 slots per page
 * const { saveSlots } = selectSaveSlotPage({ state }, { slotsPerPage: 12 });
 * // Returns: [slot1, slot2, ..., slot12]
 *
 * @example
 * // Output data format example (Page 1, default 6 slots):
 * {
 *   saveSlots: [
 *     {
 *       slotId: 1,
 *       savedAt: 1704556800000,
 *       image: "data:image/png;base64,iVBORw0KGgoAAAANS...",
 *       state: { contexts: [...] }
 *     },
 *     { slotId: 2 },  // Empty slot (not saved)
 *     {
 *       slotId: 3,
 *       savedAt: 1704643200000,
 *       image: "data:image/png;base64,iVBORw0KGgoAAAANS...",
 *       state: { contexts: [...] }
 *     },
 *     { slotId: 4 },  // Empty slot
 *     { slotId: 5 },  // Empty slot
 *     {
 *       slotId: 6,
 *       savedAt: 1704729600000,
 *       image: "data:image/png;base64,iVBORw0KGgoAAAANS...",
 *       state: { contexts: [...] }
 *     }
 *   ]
 * }
 */
export const selectSaveSlotPage = (
  { state },
  { slotsPerPage = DEFAULT_SAVE_SLOT_PAGE_SIZE } = {},
) => {
  const runtime = selectRuntime({ state });
  const saveLoadPagination = runtime.saveLoadPagination ?? 1;
  const startSlot = (saveLoadPagination - 1) * slotsPerPage + 1;

  const slots = [];

  for (let i = 0; i < slotsPerPage; i++) {
    const slotId = startSlot + i;
    const slotData =
      (state.global.saveSlots &&
        state.global.saveSlots[toSlotStorageKey(slotId)]) ||
      {};
    slots.push({
      ...slotData,
      slotId,
    });
  }

  return { saveSlots: slots };
};

export const selectSaveSlots = selectSaveSlotMap;
export const selectCurrentPageSlots = selectSaveSlotPage;

export const shouldSettleCurrentLinePresentation = (state) => {
  const lastContext = state.contexts?.[state.contexts.length - 1];
  const rollback = lastContext?.rollback;
  if (
    !rollback ||
    !Array.isArray(rollback.timeline) ||
    typeof rollback.currentIndex !== "number"
  ) {
    return false;
  }

  return (
    rollback.currentIndex >= 0 &&
    rollback.currentIndex < rollback.timeline.length - 1
  );
};

const getSaveSlotPageSize = (state, presentationState) => {
  const layouts = state.projectData.resources?.layouts ?? {};
  const overlayLayoutIds = [...(state.global.overlayStack ?? [])]
    .reverse()
    .map((overlay) => overlay?.resourceId);
  const layoutIds = [...overlayLayoutIds, presentationState.layout?.resourceId];

  for (const layoutId of layoutIds) {
    if (
      typeof layoutId !== "string" ||
      !Object.prototype.hasOwnProperty.call(layouts, layoutId)
    ) {
      continue;
    }

    const paginationSize = layouts[layoutId]?.paginationSize;
    if (Number.isInteger(paginationSize) && paginationSize > 0) {
      return paginationSize;
    }
  }

  return DEFAULT_SAVE_SLOT_PAGE_SIZE;
};

export const selectRenderState = ({ state }, options = {}) => {
  const presentationState = selectPresentationState({ state });
  const previousPresentationState = selectPreviousPresentationState({ state });
  const authoredCurrentLineActions =
    selectCurrentLine({ state })?.actions ?? {};
  const pendingScreenTransition = state.global.pendingScreenTransition;
  const currentLineActions = pendingScreenTransition?.animations
    ? {
        ...authoredCurrentLineActions,
        screen: cloneStateValue(pendingScreenTransition),
      }
    : authoredCurrentLineActions;
  const previousPresentationStateForRender =
    pendingScreenTransition?.animations && previousPresentationState === null
      ? {}
      : previousPresentationState;
  const { sectionId } = selectCurrentPointer({ state }).pointer;
  const { sceneId: currentSceneId } = findSectionInProjectData(
    state.projectData,
    sectionId,
  );
  const runtime = {
    ...selectRuntime({ state }),
    localizationPackages: selectLocalizationPackages({ state }),
  };
  const activePersistentAnimations = options?.activePersistentAnimations ?? [];
  const restoredPersistentAnimations =
    options?.restoredPersistentAnimations ?? [];
  const activeForm = selectActiveForm({ state });
  const isChoiceVisible = selectIsChoiceVisible({ state });
  const imageGallery = selectImageGallery({ state });
  const musicRoom = selectMusicRoom({ state });
  const sceneReplay = selectSceneReplay({ state });

  const allVariables = selectAllVariables({ state });

  const { saveSlots } = selectSaveSlotPage(
    { state },
    { slotsPerPage: getSaveSlotPageSize(state, presentationState) },
  );
  const settleCurrentLinePresentation =
    shouldSettleCurrentLinePresentation(state);

  const renderState = constructRenderState({
    presentationState,
    previousBgmRender: options?.previousBgmRender,
    previousPresentationState: previousPresentationStateForRender,
    currentLineActions,
    resources: state.projectData.resources,
    currentSceneId,
    screen: state.projectData.screen,
    dialogueUIHidden: runtime.dialogueUIHidden,
    autoMode: runtime.autoMode,
    skipMode: runtime.skipMode,
    isChoiceVisible,
    isFormVisible: !!activeForm,
    canRollback: selectCanRollback({ state }),
    skipOnlyViewedLines: !runtime.skipUnseenText,
    isLineCompleted: runtime.isLineCompleted,
    skipTransitionsAndAnimations:
      !!runtime.skipTransitionsAndAnimations || settleCurrentLinePresentation,
    overlayStack: state.global.overlayStack,
    confirmDialog: state.global.confirmDialog,
    form: activeForm,
    dialogueHistory: selectDialogueHistory({ state }),
    saveSlots,
    variables: allVariables,
    runtime,
    activePersistentAnimations,
    restoredPersistentAnimations,
    imageGallery,
    musicRoom,
    sceneReplay,
    musicRoomPlayer: cloneStateValue(state.global.musicRoomPlayer),
    activeAudioEffects: options?.activeAudioEffects ?? [],
  });
  return renderState;
};

/**************************
 * Actions
 *************************/
export const showConfirmDialog = ({ state }, payload) => {
  state.global.confirmDialog = normalizeConfirmDialogPayload(payload);
  state.global.pendingEffects.push({ name: "render" });
  return state;
};

export const hideConfirmDialog = ({ state }) => {
  if (!state.global.confirmDialog) {
    return state;
  }

  clearConfirmDialog(state);
  state.global.pendingEffects.push({ name: "render" });
  return state;
};

export const pushOverlay = ({ state, rollbackActionBatchStack }, payload) => {
  state.global.overlayStack.push(payload);
  state.global.pendingEffects.push({ name: "render" });
  recordRollbackAction(state, "pushOverlay", payload, rollbackActionBatchStack);
  return state;
};

export const popOverlay = ({ state, rollbackActionBatchStack }) => {
  state.global.overlayStack.pop();
  state.global.pendingEffects.push({ name: "render" });
  recordRollbackAction(
    state,
    "popOverlay",
    undefined,
    rollbackActionBatchStack,
  );
  return state;
};

export const replaceLastOverlay = (
  { state, rollbackActionBatchStack },
  payload,
) => {
  if (state.global.overlayStack.length > 0) {
    state.global.overlayStack[state.global.overlayStack.length - 1] = payload;
  }
  state.global.pendingEffects.push({ name: "render" });
  recordRollbackAction(
    state,
    "replaceLastOverlay",
    payload,
    rollbackActionBatchStack,
  );
  return state;
};

export const clearOverlays = ({ state, rollbackActionBatchStack }) => {
  state.global.overlayStack = [];
  clearConfirmDialog(state);
  clearFormDrafts(state);
  state.global.pendingEffects.push({ name: "render" });
  recordRollbackAction(
    state,
    "clearOverlays",
    undefined,
    rollbackActionBatchStack,
  );
  return state;
};

const queuePlaybackTimerCleanupForEnteredLine = (
  state,
  { activeInteraction },
) => {
  if (state.global.autoMode) {
    state.global.pendingEffects.push({
      name: "clearAutoNextTimer",
    });
  }

  if (activeInteraction && state.global.skipMode) {
    state.global.pendingEffects.push({
      name: "clearSkipNextTimer",
    });
  }

  if (state.global.nextLineConfig?.auto?.enabled) {
    state.global.pendingEffects.push({
      name: "clearNextLineConfigTimer",
    });
  }
};

const queueEnteredLineEffects = (state, pointer, { screenTransition } = {}) => {
  state.global.isLineCompleted = false;
  setPendingScreenTransition(state, screenTransition);

  clearFormDrafts(state);

  const activeInteraction = selectActiveInteraction({ state }, { pointer });
  const isChoiceVisible =
    activeInteraction?.source === CHOICE_INTERACTION_SOURCE;
  const isFormVisible = activeInteraction?.source === FORM_INTERACTION_SOURCE;
  queuePlaybackTimerCleanupForEnteredLine(state, { activeInteraction });

  const activeSceneReplayContext = getActiveSceneReplayContext(state);
  const handleLineActionsEffect = {
    name: "handleLineActions",
  };
  if (typeof activeSceneReplayContext?.sceneReplay?.sceneId === "string") {
    const entryId = nextSceneReplayEntryId(state);
    activeSceneReplayContext.sceneReplay.entryId = entryId;
    handleLineActionsEffect.payload = {
      sceneReplaySceneId: activeSceneReplayContext.sceneReplay.sceneId,
      entryId,
    };
  }
  state.global.pendingEffects.push(handleLineActionsEffect);

  return {
    isChoiceVisible,
    isFormVisible,
    activeInteraction,
  };
};

// Skip mode pauses on a choice, a form, or a line that turns manual advance
// off. Restart its timer once the reader leaves that line for one skip may
// advance.
const resumeSkipTimerAfterPause = (
  state,
  { previousInteraction, nextInteraction, readerAdvanceWasAllowed },
) => {
  const leftBlockingInteraction =
    previousInteraction?.source === CHOICE_INTERACTION_SOURCE ||
    previousInteraction?.source === FORM_INTERACTION_SOURCE;
  const leftNoAdvanceLine = readerAdvanceWasAllowed === false;
  if (
    (!leftBlockingInteraction && !leftNoAdvanceLine) ||
    nextInteraction ||
    !state.global.skipMode ||
    !isReaderAdvanceAllowed(state)
  ) {
    return;
  }

  state.global.pendingEffects.push({
    name: "startSkipNextTimer",
  });
};

export const startAutoMode = ({ state, playbackOwnership }) => {
  if (selectActiveInteraction({ state })) {
    return state;
  }

  if (state.global.skipMode) {
    state.global.skipMode = false;
    state.global.pendingEffects.push({
      name: "clearSkipNextTimer",
    });
  }
  state.global.autoMode = true;
  state.global.pendingEffects.push({
    name: "clearAutoNextTimer",
  });

  // Only start timer immediately if line is already completed
  // Otherwise, markLineCompleted will start it when renderComplete fires
  if (
    state.global.isLineCompleted &&
    doesAutoModeTimeCurrentLine(state, playbackOwnership)
  ) {
    state.global.pendingEffects.push({
      name: "startAutoNextTimer",
      payload: {
        delay: selectAutoForwardTimerDelay({ state }),
      },
    });
  }

  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

export const stopAutoMode = ({ state }) => {
  state.global.autoMode = false;
  state.global.pendingEffects.push({
    name: "clearAutoNextTimer",
  });
  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

export const toggleAutoMode = (context) => {
  const { state } = context;
  const autoMode = state.global.autoMode;
  if (selectActiveInteraction({ state }) && !autoMode) {
    return state;
  }

  if (autoMode) {
    stopAutoMode({ state });
  } else {
    // Pass the whole context: startAutoMode reads playbackOwnership to see
    // whether rollback stopped this line's authored timer.
    startAutoMode(context);
  }
  return state;
};

export const startSkipMode = ({ state }) => {
  // if (state.global.nextLineConfig.manual.enabled === false) {
  //   return state;
  // }

  if (selectActiveInteraction({ state })) {
    return state;
  }

  if (state.global.autoMode) {
    state.global.autoMode = false;
    state.global.pendingEffects.push({
      name: "clearAutoNextTimer",
    });
  }
  state.global.skipMode = true;
  state.global.pendingEffects.push({
    name: "clearSkipNextTimer",
  });
  if (isReaderAdvanceAllowed(state)) {
    state.global.pendingEffects.push({
      name: "startSkipNextTimer",
    });
  }
  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

export const stopSkipMode = ({ state }) => {
  state.global.skipMode = false;
  state.global.pendingEffects.push({
    name: "clearSkipNextTimer",
  });
  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

export const toggleSkipMode = ({ state }) => {
  // if (state.global.nextLineConfig.manual.enabled === false) {
  //   const skipMode = selectSkipMode({ state });
  //   if (!skipMode) {
  //     return state;
  //   }
  // }

  const skipMode = selectSkipMode({ state });
  if (selectActiveInteraction({ state }) && !skipMode) {
    return state;
  }

  if (skipMode) {
    stopSkipMode({ state });
  } else {
    startSkipMode({ state });
  }
  return state;
};

export const showDialogueUI = ({ state, rollbackActionBatchStack }) => {
  state.global.dialogueUIHidden = false;
  state.global.pendingEffects.push({
    name: "render",
  });
  recordRollbackAction(
    state,
    "showDialogueUI",
    undefined,
    rollbackActionBatchStack,
  );
  return state;
};

export const hideDialogueUI = ({ state, rollbackActionBatchStack }) => {
  state.global.dialogueUIHidden = true;
  state.global.pendingEffects.push({
    name: "render",
  });
  recordRollbackAction(
    state,
    "hideDialogueUI",
    undefined,
    rollbackActionBatchStack,
  );
  return state;
};

export const toggleDialogueUI = (context) => {
  const { state } = context;
  const dialogueUIHidden = selectDialogueUIHidden({ state });
  if (dialogueUIHidden) {
    showDialogueUI(context);
  } else {
    hideDialogueUI(context);
  }
  return state;
};

const setGlobalRuntimeField = (state, runtimeId, value) => {
  applyRuntimeValue(state, runtimeId, value);
  queueGlobalRuntimePersistence(state);
  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

const setContextRuntimeField = (
  state,
  runtimeId,
  value,
  actionType,
  rollbackActionBatchStack,
) => {
  const normalizedValue = applyRuntimeValue(state, runtimeId, value);
  state.global.pendingEffects.push({
    name: "render",
  });
  recordRollbackAction(
    state,
    actionType,
    {
      value: normalizedValue,
    },
    rollbackActionBatchStack,
  );
  return state;
};

export const setDialogueTextSpeed = ({ state }, payload) => {
  return setGlobalRuntimeField(state, "dialogueTextSpeed", payload?.value);
};

export const setAutoForwardDelay = ({ state, playbackOwnership }, payload) => {
  setGlobalRuntimeField(state, "autoForwardDelay", payload?.value);
  if (
    state.global.autoMode &&
    state.global.isLineCompleted &&
    !selectActiveInteraction({ state }) &&
    doesAutoModeTimeCurrentLine(state, playbackOwnership)
  ) {
    state.global.pendingEffects.push({
      name: "startAutoNextTimer",
      payload: { delay: selectAutoForwardTimerDelay({ state }) },
    });
  }
  return state;
};

export const setAutoForwardSpeed = ({ state, playbackOwnership }, payload) => {
  setGlobalRuntimeField(state, "autoForwardSpeed", payload?.value);
  if (
    state.global.autoMode &&
    state.global.isLineCompleted &&
    !selectActiveInteraction({ state }) &&
    doesAutoModeTimeCurrentLine(state, playbackOwnership)
  ) {
    state.global.pendingEffects.push({
      name: "startAutoNextTimer",
      payload: { delay: selectAutoForwardTimerDelay({ state }) },
    });
  }
  return state;
};

export const setSkipUnseenText = ({ state }, payload) => {
  return setGlobalRuntimeField(state, "skipUnseenText", payload?.value);
};

export const setSkipTransitionsAndAnimations = ({ state }, payload) => {
  return setGlobalRuntimeField(
    state,
    "skipTransitionsAndAnimations",
    payload?.value,
  );
};

export const setSoundVolume = ({ state }, payload) => {
  return setGlobalRuntimeField(state, "soundVolume", payload?.value);
};

export const setMusicVolume = ({ state }, payload) => {
  return setGlobalRuntimeField(state, "musicVolume", payload?.value);
};

export const setMuteAll = ({ state }, payload) => {
  return setGlobalRuntimeField(state, "muteAll", payload?.value);
};

export const setSaveLoadPagination = (
  { state, rollbackActionBatchStack },
  payload,
) => {
  return setContextRuntimeField(
    state,
    "saveLoadPagination",
    payload?.value,
    "setSaveLoadPagination",
    rollbackActionBatchStack,
  );
};

export const incrementSaveLoadPagination = ({
  state,
  rollbackActionBatchStack,
}) => {
  const nextValue =
    selectRuntimeValueFromState(state, "saveLoadPagination") + 1;
  setContextRuntimeField(
    state,
    "saveLoadPagination",
    nextValue,
    "incrementSaveLoadPagination",
    rollbackActionBatchStack,
  );
  return state;
};

export const decrementSaveLoadPagination = ({
  state,
  rollbackActionBatchStack,
}) => {
  const nextValue =
    selectRuntimeValueFromState(state, "saveLoadPagination") - 1;
  setContextRuntimeField(
    state,
    "saveLoadPagination",
    nextValue,
    "decrementSaveLoadPagination",
    rollbackActionBatchStack,
  );
  return state;
};

export const setMenuPage = ({ state, rollbackActionBatchStack }, payload) => {
  return setContextRuntimeField(
    state,
    "menuPage",
    payload?.value,
    "setMenuPage",
    rollbackActionBatchStack,
  );
};

export const setMenuEntryPoint = (
  { state, rollbackActionBatchStack },
  payload,
) => {
  return setContextRuntimeField(
    state,
    "menuEntryPoint",
    payload?.value,
    "setMenuEntryPoint",
    rollbackActionBatchStack,
  );
};

export const clearPendingEffects = ({ state }) => {
  state.global.pendingEffects = [];
  return state;
};

export const appendPendingEffect = ({ state }, payload) => {
  state.global.pendingEffects.push(payload);
  return state;
};

export const completeAchievement = ({ state }, payload) => {
  if (getActiveSceneReplayContext(state)) {
    return state;
  }
  const resourceId = payload?.resourceId;
  getAchievementForAction(state, resourceId);

  state.global.pendingEffects.push({
    name: "completeAchievement",
    payload: { resourceId },
  });
  return state;
};

export const setAchievementProgress = ({ state }, payload) => {
  if (getActiveSceneReplayContext(state)) {
    return state;
  }
  const resourceId = payload?.resourceId;
  const achievement = getAchievementForAction(state, resourceId);
  if (achievement.type !== "number") {
    throw new Error(
      `Achievement resource "${resourceId}" does not support numeric progress`,
    );
  }

  const currentProgress = payload?.current;
  if (!Number.isInteger(currentProgress) || currentProgress < 0) {
    throw new Error(
      `Achievement progress for "${resourceId}" must be a non-negative integer`,
    );
  }

  if (!Number.isInteger(achievement.target) || achievement.target < 1) {
    throw new Error(
      `Achievement resource "${resourceId}" must have a positive integer target`,
    );
  }

  const current = Math.min(currentProgress, achievement.target);
  state.global.pendingEffects.push({
    name: "setAchievementProgress",
    payload: {
      resourceId,
      current,
      target: achievement.target,
      completed: current >= achievement.target,
    },
  });
  return state;
};

const getSectionTransitionEntryLine = (section) => section?.lines?.[0];

const transitionToSection = (
  state,
  { sectionId, resetStoryState = false, screen },
) => {
  const hasScreenTransition = !!normalizeScreenTransitionPayload(screen);
  const targetSection = selectSection({ state }, { sectionId });
  if (!targetSection) {
    console.warn(`Section not found: ${sectionId}`);
    return state;
  }

  const firstLine = getSectionTransitionEntryLine(targetSection);
  if (!firstLine) {
    console.warn(`Section ${sectionId} has no lines`);
    return state;
  }

  if (
    resetStoryState &&
    !resetCurrentStoryState(state, { queueRender: !hasScreenTransition })
  ) {
    return state;
  }

  const previousInteraction = selectActiveInteraction({ state });
  const readerAdvanceWasAllowed = isReaderAdvanceAllowed(state);
  // A single-line config belongs to the line being left, however the story
  // leaves it.
  resetNextLineConfigIfSingleLine(state);

  if (resetStoryState && state.global.skipMode) {
    stopSkipMode({ state });
  }

  const lastContext = state.contexts?.[state.contexts.length - 1];
  if (lastContext) {
    const pointers = ensureReadPointerState(lastContext);
    const previousReadPointer = pointers.read;
    if (!resetStoryState) {
      recordViewedLine(state, {
        sectionId: previousReadPointer?.sectionId,
        lineId: previousReadPointer?.lineId,
      });
    }

    if (!lastContext.rollback) {
      ensureRollbackState(lastContext, { compatibilityAnchor: true });
    }

    pointers.read = {
      sectionId,
      lineId: firstLine.id,
    };

    if (resetStoryState) {
      lastContext.rollback = createRollbackState({
        pointer: pointers.read,
      });
    } else {
      appendRollbackCheckpoint(state, {
        sectionId,
        lineId: firstLine.id,
      });
    }
  }

  const { activeInteraction } = queueEnteredLineEffects(
    state,
    lastContext?.pointers?.read,
    {
      screenTransition: screen,
    },
  );
  resumeSkipTimerAfterPause(state, {
    previousInteraction,
    nextInteraction: activeInteraction,
    readerAdvanceWasAllowed,
  });
  return state;
};

/**
 * @deprecated Use sectionTransition with `resetStory: true`. Kept so existing
 * project data keeps working.
 */
export const resetStoryAtSection = ({ state }, payload) => {
  if (getActiveSceneReplayContext(state)) {
    throw new Error("Cannot reset the story while a scene replay is active");
  }
  return transitionToSection(state, {
    sectionId: payload?.sectionId,
    resetStoryState: true,
    screen: payload?.screen,
  });
};

const ensureAccountViewedRegistry = (state) => {
  state.global.accountViewedRegistry = ensureViewedRegistryShape(
    state.global.accountViewedRegistry,
  );
  return state.global.accountViewedRegistry;
};

const queueScopedDataPersistence = (state, updates) => {
  if (!Array.isArray(updates) || updates.length === 0) {
    return;
  }

  state.global.pendingEffects.push({
    name: "applyScopedDataUpdates",
    payload: {
      updates: updates.map((update) => ({
        scope: update.scope,
        path: update.path,
        op: update.op,
        value: cloneStateValue(update.value),
      })),
    },
  });
};

const queueAccountViewedRegistryPatchPersistence = (
  state,
  accountViewedPatch,
) => {
  queueScopedDataPersistence(state, [
    {
      scope: "account",
      path: "viewedRegistry",
      op: "markViewed",
      value: {
        sections: (Array.isArray(accountViewedPatch?.sections)
          ? accountViewedPatch.sections
          : []
        ).map((section) => ({
          sectionId: section.sectionId,
          ...(section.lastLineId === undefined
            ? {}
            : { lineId: section.lastLineId }),
        })),
        resources: Array.isArray(accountViewedPatch?.resources)
          ? accountViewedPatch.resources
          : [],
      },
    },
  ]);
};

const recordViewedLineInRegistry = (state, registry, { sectionId, lineId }) => {
  if (!sectionId || !lineId) {
    return false;
  }

  const targetRegistry = isRecord(registry) ? registry : {};
  if (!Array.isArray(targetRegistry.sections)) {
    targetRegistry.sections = [];
  }
  const section = targetRegistry.sections.find(
    (section) => section.sectionId === sectionId,
  );

  if (section) {
    if (section.lastLineId === undefined) {
      return false;
    }

    // Update existing section only if new line is after the current lastLineId
    const foundSection = selectSection({ state }, { sectionId });
    if (foundSection?.lines) {
      const lastLineIndex = findSectionLineIndex(
        foundSection.lines,
        section.lastLineId,
      );
      const newLineIndex = findSectionLineIndex(foundSection.lines, lineId);

      // Update only if newLineIndex is greater (later in the section) or if lastLineId not found
      if (lastLineIndex === -1 || newLineIndex > lastLineIndex) {
        if (section.lastLineId === lineId) {
          return false;
        }
        section.lastLineId = lineId;
        return true;
      }
    } else {
      // Fallback: if we can't find the section or lastLineId is undefined, just update
      if (section.lastLineId === lineId) {
        return false;
      }
      section.lastLineId = lineId;
      return true;
    }

    return false;
  } else {
    // Add new section
    targetRegistry.sections.push({
      sectionId,
      lastLineId: lineId,
    });
    return true;
  }
};

const recordViewedLine = (state, payload) => {
  if (
    getActiveSceneReplayContext(state) ||
    state.global.accountViewedRegistry === undefined
  ) {
    return;
  }

  const accountChanged = recordViewedLineInRegistry(
    state,
    ensureAccountViewedRegistry(state),
    payload,
  );

  if (accountChanged) {
    queueAccountViewedRegistryPatchPersistence(state, {
      sections: [{ sectionId: payload.sectionId, lastLineId: payload.lineId }],
      resources: [],
    });
  }
};

export const addViewedLine = ({ state }, payload) => {
  recordViewedLine(state, payload);

  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

export const addViewedResource = ({ state }, payload) => {
  if (getActiveSceneReplayContext(state)) {
    return state;
  }
  const { resourceId } = payload;
  if (state.global.accountViewedRegistry !== undefined) {
    const accountRegistry = ensureAccountViewedRegistry(state);
    const existingAccountResource = accountRegistry.resources.find(
      (resource) => resource.resourceId === resourceId,
    );

    if (!existingAccountResource) {
      accountRegistry.resources.push({
        resourceId,
      });
      queueAccountViewedRegistryPatchPersistence(state, {
        sections: [],
        resources: [{ resourceId }],
      });
    }
  }

  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

// The resources a presentation shows or plays: its background, visual items,
// character sprites, dialogue speaker sprites, and BGM sounds.
const collectPresentationResourceIds = (presentationState) => {
  const resourceIds = new Set();
  const addResourceId = (resourceId) => {
    if (typeof resourceId === "string" && resourceId.length > 0) {
      resourceIds.add(resourceId);
    }
  };

  addResourceId(presentationState?.background?.resourceId);
  presentationState?.visual?.items?.forEach((item) => {
    addResourceId(item?.resourceId);
  });
  presentationState?.character?.items?.forEach((item) => {
    item?.sprites?.forEach((sprite) => addResourceId(sprite?.resourceId));
  });
  presentationState?.dialogue?.character?.sprite?.items?.forEach((item) => {
    addResourceId(item?.resourceId);
  });
  addResourceId(presentationState?.bgm?.resourceId);
  presentationState?.bgm?.sounds?.forEach((sound) => {
    addResourceId(sound?.resourceId);
  });

  return [...resourceIds];
};

// Marks every resource the current line's presentation shows or plays as
// viewed, so image gallery variants and music room tracks unlock once the
// player reaches a line that shows them. Runs after the actions of a line the
// player enters. A scene replay records nothing, as with viewed lines.
export const recordViewedPresentationResources = ({ state }) => {
  if (
    getActiveSceneReplayContext(state) ||
    state.global.accountViewedRegistry === undefined
  ) {
    return state;
  }

  const presentationResourceIds = collectPresentationResourceIds(
    selectPresentationState({ state }),
  );
  if (presentationResourceIds.length === 0) {
    return state;
  }

  const accountRegistry = ensureAccountViewedRegistry(state);
  const viewedResourceIds = new Set(
    accountRegistry.resources.map((resource) => resource.resourceId),
  );
  const newResources = presentationResourceIds
    .filter((resourceId) => !viewedResourceIds.has(resourceId))
    .map((resourceId) => ({ resourceId }));
  if (newResources.length === 0) {
    return state;
  }

  accountRegistry.resources.push(...newResources);
  queueAccountViewedRegistryPatchPersistence(state, {
    sections: [],
    resources: newResources,
  });
  return state;
};

const assertImageGalleryActionPayload = (actionName, payload, allowedKeys) => {
  if (!isRecord(payload)) {
    throw new Error(`${actionName} payload must be an object`);
  }
  Object.keys(payload).forEach((key) => {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `${actionName} payload contains unsupported property "${key}"`,
      );
    }
  });
};

const assertNonEmptyImageGalleryActionId = (actionName, fieldName, value) => {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${actionName} requires a non-empty ${fieldName}`);
  }
};

const setImageGalleryNavigation = (state, nextNavigation) => {
  const currentNavigation = state.global.imageGalleryNavigation;
  if (
    currentNavigation.groupId === nextNavigation.groupId &&
    currentNavigation.variantId === nextNavigation.variantId &&
    currentNavigation.pageIndex === nextNavigation.pageIndex
  ) {
    return;
  }

  state.global.imageGalleryNavigation = nextNavigation;
  state.global.pendingEffects.push({ name: "render" });
};

export const showImageGalleryVariant = ({ state }, payload) => {
  const actionName = "showImageGalleryVariant";
  assertImageGalleryActionPayload(
    actionName,
    payload,
    SHOW_IMAGE_GALLERY_VARIANT_KEYS,
  );
  assertNonEmptyImageGalleryActionId(actionName, "groupId", payload.groupId);
  if (Object.prototype.hasOwnProperty.call(payload, "variantId")) {
    assertNonEmptyImageGalleryActionId(
      actionName,
      "variantId",
      payload.variantId,
    );
  }

  const gallery = state.projectData?.resources?.imageGallery;
  if (gallery === undefined) {
    return state;
  }
  const groupIndex = gallery.groups.findIndex(
    (group) => group.id === payload.groupId,
  );
  const group = gallery.groups[groupIndex];
  if (!group) {
    return state;
  }

  const variant =
    payload.variantId === undefined
      ? group.variants[0]
      : group.variants.find((item) => item.id === payload.variantId);
  if (!variant || isImageGalleryVariantLocked(state, variant)) {
    return state;
  }

  setImageGalleryNavigation(state, {
    groupId: group.id,
    variantId: variant.id,
    pageIndex: Math.floor(groupIndex / gallery.pageSize),
  });
  return state;
};

const moveImageGalleryVariant = (state, payload, offset, actionName) => {
  assertImageGalleryActionPayload(
    actionName,
    payload,
    EMPTY_IMAGE_GALLERY_ACTION_KEYS,
  );
  const gallery = state.projectData?.resources?.imageGallery;
  if (gallery === undefined) {
    return state;
  }

  const navigation = state.global.imageGalleryNavigation;
  if (
    typeof navigation.groupId !== "string" ||
    typeof navigation.variantId !== "string"
  ) {
    return state;
  }

  const group = gallery.groups.find((item) => item.id === navigation.groupId);
  const variantIndex = group?.variants.findIndex(
    (variant) => variant.id === navigation.variantId,
  );
  if (!group || variantIndex === undefined || variantIndex < 0) {
    return state;
  }

  const variant = findUnlockedImageGalleryVariant(
    state,
    group.variants,
    variantIndex,
    offset,
  );
  if (!variant) {
    return state;
  }

  setImageGalleryNavigation(state, {
    ...navigation,
    variantId: variant.id,
  });
  return state;
};

export const moveToPreviousImageGalleryVariant = ({ state }, payload) =>
  moveImageGalleryVariant(
    state,
    payload,
    -1,
    "moveToPreviousImageGalleryVariant",
  );

export const moveToNextImageGalleryVariant = ({ state }, payload) =>
  moveImageGalleryVariant(state, payload, 1, "moveToNextImageGalleryVariant");

export const clearImageGallerySelection = ({ state }, payload) => {
  const actionName = "clearImageGallerySelection";
  assertImageGalleryActionPayload(
    actionName,
    payload,
    EMPTY_IMAGE_GALLERY_ACTION_KEYS,
  );
  if (state.projectData?.resources?.imageGallery === undefined) {
    return state;
  }

  const navigation = state.global.imageGalleryNavigation;
  setImageGalleryNavigation(state, {
    groupId: null,
    variantId: null,
    pageIndex: navigation.pageIndex,
  });
  return state;
};

const moveToImageGalleryPageIndex = (state, pageIndex) => {
  const gallery = state.projectData?.resources?.imageGallery;
  if (gallery === undefined) {
    return state;
  }

  const pageCount = getImageGalleryPageCount(gallery);
  if (pageIndex >= pageCount) {
    return state;
  }

  const navigation = state.global.imageGalleryNavigation;
  const currentPageIndex = getEffectiveImageGalleryPageIndex(
    gallery,
    navigation,
  );
  if (pageIndex === currentPageIndex) {
    return state;
  }

  setImageGalleryNavigation(state, {
    groupId: null,
    variantId: null,
    pageIndex,
  });
  return state;
};

export const moveToImageGalleryPage = ({ state }, payload) => {
  const actionName = "moveToImageGalleryPage";
  assertImageGalleryActionPayload(
    actionName,
    payload,
    MOVE_TO_IMAGE_GALLERY_PAGE_KEYS,
  );
  if (!Number.isInteger(payload.pageIndex) || payload.pageIndex < 0) {
    throw new Error(
      "moveToImageGalleryPage requires a non-negative integer pageIndex",
    );
  }

  return moveToImageGalleryPageIndex(state, payload.pageIndex);
};

const moveImageGalleryPage = (state, payload, offset, actionName) => {
  assertImageGalleryActionPayload(
    actionName,
    payload,
    EMPTY_IMAGE_GALLERY_ACTION_KEYS,
  );
  const gallery = state.projectData?.resources?.imageGallery;
  if (gallery === undefined) {
    return state;
  }
  const currentPageIndex = getEffectiveImageGalleryPageIndex(
    gallery,
    state.global.imageGalleryNavigation,
  );
  const targetPageIndex = currentPageIndex + offset;
  if (targetPageIndex < 0) {
    return state;
  }
  return moveToImageGalleryPageIndex(state, targetPageIndex);
};

export const moveToNextImageGalleryPage = ({ state }, payload) =>
  moveImageGalleryPage(state, payload, 1, "moveToNextImageGalleryPage");

export const moveToPreviousImageGalleryPage = ({ state }, payload) =>
  moveImageGalleryPage(state, payload, -1, "moveToPreviousImageGalleryPage");

const assertMusicRoomActionPayload = (actionName, payload, allowedKeys) => {
  if (!isRecord(payload)) {
    throw new Error(`${actionName} payload must be an object`);
  }
  Object.keys(payload).forEach((key) => {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `${actionName} payload contains unsupported property "${key}"`,
      );
    }
  });
};

const assertNonEmptyMusicRoomTrackId = (actionName, trackId) => {
  if (typeof trackId !== "string" || trackId.length === 0) {
    throw new Error(`${actionName} requires a non-empty trackId`);
  }
};

const queueMusicRoomRender = (state) => {
  state.global.pendingEffects.push({ name: "render" });
};

const playMusicRoomTrackState = (state, track) => {
  const musicRoom = state.projectData.resources.musicRoom;
  const player = state.global.musicRoomPlayer;
  const wasSelected = player.trackId !== null;
  const isSameTrack = player.trackId === track.id;
  let bgmPlayback = player.bgmPlayback;

  if (!wasSelected) {
    bgmPlayback = {
      commandId: nextAudioCommandId(state),
      operation: "pause",
    };
  }

  const playback = createMusicRoomPlaybackCommand(state, "play", 0);
  const trackIndex = musicRoom.tracks.indexOf(track);
  const retainedDuration = isSameTrack ? player.durationMs : null;
  state.global.musicRoomPlayer = {
    trackId: track.id,
    pageIndex: Math.floor(trackIndex / musicRoom.pageSize),
    status: "playing",
    readiness: retainedDuration === null ? "loading" : "ready",
    positionMs: 0,
    durationMs: retainedDuration,
    playback,
    seekFallback: null,
    bgmPlayback,
  };
  queueMusicRoomRender(state);
};

export const playMusicRoomTrack = ({ state }, payload) => {
  const actionName = "playMusicRoomTrack";
  assertMusicRoomActionPayload(actionName, payload, PLAY_MUSIC_ROOM_TRACK_KEYS);
  assertNonEmptyMusicRoomTrackId(actionName, payload.trackId);

  const musicRoom = state.projectData?.resources?.musicRoom;
  const track = musicRoom?.tracks.find((item) => item.id === payload.trackId);
  if (!track || isMusicRoomTrackLocked(state, track)) {
    return state;
  }

  playMusicRoomTrackState(state, track);
  return state;
};

export const playMusicRoom = ({ state }, payload) => {
  const actionName = "playMusicRoom";
  assertMusicRoomActionPayload(
    actionName,
    payload,
    EMPTY_MUSIC_ROOM_ACTION_KEYS,
  );

  const player = state.global.musicRoomPlayer;
  if (player.trackId === null || player.status === "playing") {
    return state;
  }

  const wasEnded = player.status === "ended";
  const wasError = player.readiness === "error";
  const operation = player.status === "paused" && !wasError ? "resume" : "play";
  const positionMs = wasEnded ? 0 : player.positionMs;
  player.playback = createMusicRoomPlaybackCommand(
    state,
    operation,
    operation === "play" ? positionMs : undefined,
  );
  player.seekFallback = null;
  player.status = "playing";
  player.positionMs = positionMs;
  if (wasError) {
    player.readiness = player.durationMs === null ? "loading" : "ready";
  }
  queueMusicRoomRender(state);
  return state;
};

export const pauseMusicRoom = ({ state }, payload) => {
  const actionName = "pauseMusicRoom";
  assertMusicRoomActionPayload(
    actionName,
    payload,
    EMPTY_MUSIC_ROOM_ACTION_KEYS,
  );

  const player = state.global.musicRoomPlayer;
  if (player.trackId === null || player.status !== "playing") {
    return state;
  }

  player.playback = createMusicRoomPlaybackCommand(state, "pause");
  player.seekFallback = null;
  player.status = "paused";
  queueMusicRoomRender(state);
  return state;
};

export const stopMusicRoom = ({ state }, payload) => {
  const actionName = "stopMusicRoom";
  assertMusicRoomActionPayload(
    actionName,
    payload,
    EMPTY_MUSIC_ROOM_ACTION_KEYS,
  );

  const player = state.global.musicRoomPlayer;
  if (
    player.trackId === null ||
    (player.status === "stopped" && player.positionMs === 0)
  ) {
    return state;
  }

  player.playback = createMusicRoomPlaybackCommand(state, "stop");
  player.seekFallback = null;
  player.status = "stopped";
  player.positionMs = 0;
  queueMusicRoomRender(state);
  return state;
};

export const seekMusicRoom = ({ state }, payload) => {
  const actionName = "seekMusicRoom";
  assertMusicRoomActionPayload(actionName, payload, SEEK_MUSIC_ROOM_KEYS);
  if (
    typeof payload.positionMs !== "number" ||
    !Number.isFinite(payload.positionMs) ||
    payload.positionMs < 0
  ) {
    throw new Error("seekMusicRoom requires a finite non-negative positionMs");
  }

  const player = state.global.musicRoomPlayer;
  if (
    player.trackId === null ||
    player.readiness !== "ready" ||
    player.durationMs === null ||
    payload.positionMs > player.durationMs
  ) {
    return state;
  }

  const playback = createMusicRoomPlaybackCommand(
    state,
    "seek",
    payload.positionMs,
  );
  player.seekFallback = {
    commandId: playback.commandId,
    status: player.status,
    positionMs: player.positionMs,
  };
  player.playback = playback;
  player.positionMs = payload.positionMs;
  if (payload.positionMs === player.durationMs) {
    player.status = "ended";
  } else if (player.status === "ended") {
    player.status = "stopped";
  }
  queueMusicRoomRender(state);
  return state;
};

const playAdjacentMusicRoomTrack = (state, payload, offset, actionName) => {
  assertMusicRoomActionPayload(
    actionName,
    payload,
    EMPTY_MUSIC_ROOM_ACTION_KEYS,
  );
  const musicRoom = state.projectData?.resources?.musicRoom;
  const player = state.global.musicRoomPlayer;
  if (!musicRoom || player.trackId === null) {
    return state;
  }

  const trackIndex = musicRoom.tracks.findIndex(
    (track) => track.id === player.trackId,
  );
  if (trackIndex < 0) {
    return state;
  }
  const track = findUnlockedMusicRoomTrack(
    state,
    musicRoom.tracks,
    trackIndex,
    offset,
  );
  if (!track) {
    return state;
  }

  playMusicRoomTrackState(state, track);
  return state;
};

export const playPreviousMusicRoomTrack = ({ state }, payload) =>
  playAdjacentMusicRoomTrack(state, payload, -1, "playPreviousMusicRoomTrack");

export const playNextMusicRoomTrack = ({ state }, payload) =>
  playAdjacentMusicRoomTrack(state, payload, 1, "playNextMusicRoomTrack");

export const clearMusicRoomSelection = ({ state }, payload) => {
  const actionName = "clearMusicRoomSelection";
  assertMusicRoomActionPayload(
    actionName,
    payload,
    EMPTY_MUSIC_ROOM_ACTION_KEYS,
  );
  const player = state.global.musicRoomPlayer;
  if (player.trackId === null) {
    return state;
  }

  const pageIndex = player.pageIndex;
  const bgmPlayback = {
    commandId: nextAudioCommandId(state),
    operation: "resume",
  };
  state.global.musicRoomPlayer = {
    ...createDefaultMusicRoomPlayer({ bgmPlayback }),
    pageIndex,
  };
  queueMusicRoomRender(state);
  return state;
};

const moveToMusicRoomPageIndex = (state, pageIndex) => {
  const musicRoom = state.projectData?.resources?.musicRoom;
  if (!musicRoom || pageIndex >= getMusicRoomPageCount(musicRoom)) {
    return state;
  }

  const player = state.global.musicRoomPlayer;
  const currentPageIndex = getEffectiveMusicRoomPageIndex(musicRoom, player);
  if (pageIndex === currentPageIndex) {
    return state;
  }

  player.pageIndex = pageIndex;
  queueMusicRoomRender(state);
  return state;
};

export const moveToMusicRoomPage = ({ state }, payload) => {
  const actionName = "moveToMusicRoomPage";
  assertMusicRoomActionPayload(
    actionName,
    payload,
    MOVE_TO_MUSIC_ROOM_PAGE_KEYS,
  );
  if (!Number.isInteger(payload.pageIndex) || payload.pageIndex < 0) {
    throw new Error(
      "moveToMusicRoomPage requires a non-negative integer pageIndex",
    );
  }
  return moveToMusicRoomPageIndex(state, payload.pageIndex);
};

const moveMusicRoomPage = (state, payload, offset, actionName) => {
  assertMusicRoomActionPayload(
    actionName,
    payload,
    EMPTY_MUSIC_ROOM_ACTION_KEYS,
  );
  const musicRoom = state.projectData?.resources?.musicRoom;
  if (!musicRoom) {
    return state;
  }
  const targetPageIndex =
    getEffectiveMusicRoomPageIndex(musicRoom, state.global.musicRoomPlayer) +
    offset;
  if (targetPageIndex < 0) {
    return state;
  }
  return moveToMusicRoomPageIndex(state, targetPageIndex);
};

export const moveToNextMusicRoomPage = ({ state }, payload) =>
  moveMusicRoomPage(state, payload, 1, "moveToNextMusicRoomPage");

export const moveToPreviousMusicRoomPage = ({ state }, payload) =>
  moveMusicRoomPage(state, payload, -1, "moveToPreviousMusicRoomPage");

const exitActiveSceneReplay = (state) => {
  const activeContext = getActiveSceneReplayContext(state);
  if (!activeContext) {
    return false;
  }
  if (state.contexts.length < 2) {
    throw new Error("Scene replay context has no caller context to restore");
  }

  const returnState = cloneStateValue(activeContext.sceneReplay.returnState);
  const sceneId = activeContext.sceneReplay.sceneId;
  state.global.pendingEffects = state.global.pendingEffects.filter(
    (effect) =>
      effect?.name !== "handleLineActions" ||
      effect?.payload?.sceneReplaySceneId !== sceneId,
  );
  state.contexts.pop();
  restoreSceneReplayReturnState(state, returnState);
  state.global.pendingEffects.push({ name: "render" });
  return true;
};

export const startSceneReplay = ({ state }, payload) => {
  const actionName = "startSceneReplay";
  assertImageGalleryActionPayload(actionName, payload, START_SCENE_REPLAY_KEYS);
  assertNonEmptyImageGalleryActionId(actionName, "sceneId", payload.sceneId);

  if (getActiveSceneReplayContext(state)) {
    throw new Error(
      "Cannot start a scene replay while another replay is active",
    );
  }

  const sceneReplay = state.projectData?.resources?.sceneReplay;
  const replay = sceneReplay?.replays.find(
    (candidate) => candidate.sceneId === payload.sceneId,
  );
  if (!replay || !isSceneReplayUnlocked(state, replay.sceneId)) {
    return state;
  }

  const scene = getOwnProperty(state.projectData.story.scenes, replay.sceneId);
  const sectionId = scene?.initialSectionId;
  const section = getOwnProperty(scene?.sections, sectionId);
  const initialLineId = section?.initialLineId ?? section?.lines?.[0]?.id;
  if (
    !section ||
    !initialLineId ||
    !section.lines.some((line) => line.id === initialLineId)
  ) {
    throw new Error(
      `Scene replay scene "${replay.sceneId}" has an invalid initial section`,
    );
  }

  const returnState = captureSceneReplayReturnState(state);
  prepareSceneReplayTransientState(state);
  const context = createDefaultContextState({
    pointer: {
      sceneId: replay.sceneId,
      sectionId,
      lineId: initialLineId,
    },
    projectData: state.projectData,
    kind: "sceneReplay",
    sceneReplay: {
      sceneId: replay.sceneId,
      entryId: 0,
      finishOnNextAdvance: false,
      exitOnLineCompleted: false,
      returnState,
    },
  });
  applySceneReplayInitialVariables(state, context);
  state.contexts.push(context);
  queueEnteredLineEffects(state, context.pointers.read);
  return state;
};

export const finishSceneReplay = ({ state }, payload) => {
  const actionName = "finishSceneReplay";
  assertImageGalleryActionPayload(
    actionName,
    payload,
    EMPTY_SCENE_REPLAY_ACTION_KEYS,
  );
  const activeContext = getActiveSceneReplayContext(state);
  if (activeContext) {
    activeContext.sceneReplay.finishOnNextAdvance = true;
    return state;
  }

  const currentContext = getCurrentContext(state);
  if (currentContext?.rollback?.isRestoring === true) {
    return state;
  }

  const pointer = selectCurrentPointer({ state })?.pointer;
  const { sceneId } = findSectionInProjectData(
    state.projectData,
    pointer?.sectionId,
  );
  const isDeclaredReplay =
    typeof sceneId === "string" &&
    state.projectData?.resources?.sceneReplay?.replays?.some(
      (replay) => replay.sceneId === sceneId,
    );
  if (!isDeclaredReplay) {
    return state;
  }

  state.global.accountReplayRegistry = ensureReplayRegistryShape(
    state.global.accountReplayRegistry,
  );
  if (state.global.accountReplayRegistry.sceneIds.includes(sceneId)) {
    return state;
  }

  state.global.accountReplayRegistry.sceneIds.push(sceneId);
  queueScopedDataPersistence(state, [
    {
      scope: "account",
      path: "replayRegistry",
      op: "unlock",
      value: { sceneIds: [sceneId] },
    },
  ]);
  state.global.pendingEffects.push({ name: "render" });
  return state;
};

export const exitSceneReplay = ({ state }, payload) => {
  const actionName = "exitSceneReplay";
  assertImageGalleryActionPayload(
    actionName,
    payload,
    EMPTY_SCENE_REPLAY_ACTION_KEYS,
  );
  exitActiveSceneReplay(state);
  return state;
};

const moveToSceneReplayPageIndex = (state, pageIndex) => {
  const sceneReplay = state.projectData?.resources?.sceneReplay;
  if (!sceneReplay || pageIndex >= getSceneReplayPageCount(sceneReplay)) {
    return state;
  }
  const currentPageIndex = getEffectiveSceneReplayPageIndex(
    sceneReplay,
    state.global.sceneReplayNavigation,
  );
  if (pageIndex === currentPageIndex) {
    return state;
  }

  state.global.sceneReplayNavigation.pageIndex = pageIndex;
  state.global.pendingEffects.push({ name: "render" });
  return state;
};

export const moveToSceneReplayPage = ({ state }, payload) => {
  const actionName = "moveToSceneReplayPage";
  assertImageGalleryActionPayload(
    actionName,
    payload,
    MOVE_TO_SCENE_REPLAY_PAGE_KEYS,
  );
  if (!Number.isInteger(payload.pageIndex) || payload.pageIndex < 0) {
    throw new Error(
      "moveToSceneReplayPage requires a non-negative integer pageIndex",
    );
  }
  return moveToSceneReplayPageIndex(state, payload.pageIndex);
};

const moveSceneReplayPage = (state, payload, offset, actionName) => {
  assertImageGalleryActionPayload(
    actionName,
    payload,
    EMPTY_SCENE_REPLAY_ACTION_KEYS,
  );
  const sceneReplay = state.projectData?.resources?.sceneReplay;
  if (!sceneReplay) {
    return state;
  }
  const targetPageIndex =
    getEffectiveSceneReplayPageIndex(
      sceneReplay,
      state.global.sceneReplayNavigation,
    ) + offset;
  if (targetPageIndex < 0) {
    return state;
  }
  return moveToSceneReplayPageIndex(state, targetPageIndex);
};

export const moveToNextSceneReplayPage = ({ state }, payload) =>
  moveSceneReplayPage(state, payload, 1, "moveToNextSceneReplayPage");

export const moveToPreviousSceneReplayPage = ({ state }, payload) =>
  moveSceneReplayPage(state, payload, -1, "moveToPreviousSceneReplayPage");

const getCurrentMusicRoomSoundEvent = (state, payload) => {
  const player = state.global.musicRoomPlayer;
  if (
    !isRecord(payload) ||
    payload.id !== MUSIC_ROOM_SOUND_ID ||
    player.trackId === null ||
    !player.playback ||
    payload.commandId !== player.playback.commandId
  ) {
    return null;
  }
  return player;
};

const isValidMusicRoomTimingEvent = (payload) =>
  typeof payload.positionMs === "number" &&
  Number.isFinite(payload.positionMs) &&
  payload.positionMs >= 0 &&
  typeof payload.durationMs === "number" &&
  Number.isFinite(payload.durationMs) &&
  payload.durationMs > 0 &&
  payload.positionMs <= payload.durationMs;

const applyMusicRoomTimingEvent = (
  state,
  player,
  payload,
  { readiness = player.readiness } = {},
) => {
  const changed =
    player.readiness !== readiness ||
    player.positionMs !== payload.positionMs ||
    player.durationMs !== payload.durationMs ||
    player.seekFallback !== null;
  if (!changed) {
    return state;
  }
  player.readiness = readiness;
  player.positionMs = payload.positionMs;
  player.durationMs = payload.durationMs;
  player.seekFallback = null;
  queueMusicRoomRender(state);
  return state;
};

export const musicRoomSoundReady = ({ state }, payload) => {
  const player = getCurrentMusicRoomSoundEvent(state, payload);
  if (
    !player ||
    player.readiness !== "loading" ||
    !isValidMusicRoomTimingEvent(payload)
  ) {
    return state;
  }
  return applyMusicRoomTimingEvent(state, player, payload, {
    readiness: "ready",
  });
};

export const musicRoomSoundProgress = ({ state }, payload) => {
  const player = getCurrentMusicRoomSoundEvent(state, payload);
  if (
    !player ||
    player.readiness !== "ready" ||
    !isValidMusicRoomTimingEvent(payload)
  ) {
    return state;
  }
  if (
    (player.status === "stopped" && payload.positionMs !== 0) ||
    (player.status === "ended" && payload.positionMs !== payload.durationMs)
  ) {
    return state;
  }
  return applyMusicRoomTimingEvent(state, player, payload);
};

export const musicRoomSoundComplete = ({ state }, payload) => {
  const player = getCurrentMusicRoomSoundEvent(state, payload);
  if (
    !player ||
    player.readiness !== "ready" ||
    player.status !== "playing" ||
    !isValidMusicRoomTimingEvent(payload) ||
    payload.positionMs !== payload.durationMs
  ) {
    return state;
  }

  player.status = "ended";
  player.positionMs = payload.positionMs;
  player.durationMs = payload.durationMs;
  player.seekFallback = null;
  queueMusicRoomRender(state);
  return state;
};

export const musicRoomSoundError = ({ state }, payload) => {
  const player = getCurrentMusicRoomSoundEvent(state, payload);
  if (
    !player ||
    typeof payload.errorCode !== "string" ||
    !MUSIC_ROOM_ERROR_CODES.has(payload.errorCode)
  ) {
    return state;
  }
  if (player.readiness === "error" && player.status === "stopped") {
    return state;
  }

  if (payload.errorCode === "invalid-position") {
    const fallback = player.seekFallback;
    if (
      player.playback.operation !== "seek" ||
      fallback?.commandId !== payload.commandId
    ) {
      return state;
    }
    const changed =
      player.status !== fallback.status ||
      player.positionMs !== fallback.positionMs;
    player.status = fallback.status;
    player.positionMs = fallback.positionMs;
    player.seekFallback = null;
    if (changed) {
      queueMusicRoomRender(state);
    }
    return state;
  }

  player.readiness = "error";
  player.status = "stopped";
  player.positionMs = 0;
  player.seekFallback = null;
  queueMusicRoomRender(state);
  return state;
};

/**
 * Sets the next line configuration for advancing to the next line
 * @param {Object} state - Current state object
 * @param {Object} payload - Action payload
 * @param {Object} [payload.manual] - Manual navigation configuration
 * @param {boolean} [payload.manual.enabled] - Whether manual navigation is enabled
 * @param {boolean} [payload.manual.requireLineCompleted] - Whether completion is required before advancing
 * @param {Object} [payload.auto] - Auto navigation configuration
 * @param {string} [payload.auto.trigger] - When auto navigation triggers ('fromStart' or 'fromComplete')
 * @param {number} [payload.auto.delay] - Delay in milliseconds before auto advancing
 * @param {"singleLine"|"persistent"} [payload.applyMode] - Whether config applies to one line or persists
 * @returns {Object} Updated state object
 * @description
 * If both manual and auto configurations are provided, performs complete replacement.
 * If only one configuration is provided, performs partial merge with existing config.
 */
export const setNextLineConfig = (
  { state, rollbackActionBatchStack, playbackOwnership },
  payload,
) => {
  const manual = normalizeLegacyManualNextLineConfig(payload.manual);
  const { auto, applyMode } = payload;
  const previousAutoEnabled = state.global.nextLineConfig.auto?.enabled;
  const previousAutoTrigger = state.global.nextLineConfig.auto?.trigger;
  const previousAutoDelay = state.global.nextLineConfig.auto?.delay;
  const previousApplyMode = state.global.nextLineConfig?.applyMode;
  const autoModeTimedLine = doesAutoModeTimeCurrentLine(
    state,
    playbackOwnership,
  );
  const readerAdvanceWasAllowed = isReaderAdvanceAllowed(state);
  const isRollbackRestoring =
    state.contexts?.[state.contexts.length - 1]?.rollback?.isRestoring === true;

  // If both manual and auto are provided, do complete replacement
  if (manual && auto) {
    state.global.nextLineConfig = {
      manual,
      auto,
    };
    if (applyMode !== undefined) {
      state.global.nextLineConfig.applyMode = applyMode;
    } else if (previousApplyMode !== undefined) {
      state.global.nextLineConfig.applyMode = previousApplyMode;
    }
  } else {
    // Partial update - merge only provided sections
    if (manual) {
      state.global.nextLineConfig.manual = manual;
      // state.global.nextLineConfig.manual = {
      //   ...state.global.nextLineConfig.manual,
      //   ...manual
      // };
    }

    if (auto) {
      state.global.nextLineConfig.auto = auto;
    }

    if (applyMode !== undefined) {
      state.global.nextLineConfig.applyMode = applyMode;
    }
  }

  const currentAutoEnabled = state.global.nextLineConfig.auto?.enabled;
  const currentAutoTrigger = state.global.nextLineConfig.auto?.trigger;
  const currentAutoDelay = state.global.nextLineConfig.auto?.delay;
  const activeInteraction = selectActiveInteraction({ state });
  const autoConfigChanged =
    auto !== undefined &&
    (currentAutoEnabled !== previousAutoEnabled ||
      currentAutoTrigger !== previousAutoTrigger ||
      currentAutoDelay !== previousAutoDelay);

  if (!isRollbackRestoring && autoConfigChanged) {
    const shouldRunTimer =
      !activeInteraction &&
      currentAutoEnabled === true &&
      (currentAutoTrigger === "fromStart" || state.global.isLineCompleted);
    if (shouldRunTimer) {
      state.global.pendingEffects.push({
        name: "nextLineConfigTimer",
        payload: { delay: currentAutoDelay },
      });
    } else if (previousAutoEnabled === true) {
      state.global.pendingEffects.push({
        name: "clearNextLineConfigTimer",
      });
    }
  }

  // Auto mode and skip mode follow the line's new config: pause when it turns
  // manual advance off or adds authored auto-advance, and resume when it
  // stops doing so.
  if (!isRollbackRestoring && !activeInteraction) {
    const autoModeTimesLine = doesAutoModeTimeCurrentLine(
      state,
      playbackOwnership,
    );
    if (state.global.autoMode && autoModeTimesLine !== autoModeTimedLine) {
      if (!autoModeTimesLine) {
        state.global.pendingEffects.push({ name: "clearAutoNextTimer" });
      } else if (state.global.isLineCompleted) {
        state.global.pendingEffects.push({
          name: "startAutoNextTimer",
          payload: { delay: selectAutoForwardTimerDelay({ state }) },
        });
      }
    }

    const readerAdvanceAllowed = isReaderAdvanceAllowed(state);
    if (
      state.global.skipMode &&
      readerAdvanceAllowed !== readerAdvanceWasAllowed
    ) {
      state.global.pendingEffects.push({
        name: readerAdvanceAllowed
          ? "startSkipNextTimer"
          : "clearSkipNextTimer",
      });
    }
  }

  state.global.pendingEffects.push({
    name: "render",
  });
  recordRollbackAction(
    state,
    "setNextLineConfig",
    payload,
    rollbackActionBatchStack,
  );
  return state;
};

/**
 * Saves current game state to a slot
 * @param {Object} state - Current state object
 * @param {Object} payload - Action payload
 * @param {number|string} payload.slotId - Save slot identifier
 * @param {string} payload.thumbnailImage - Base64 thumbnail image
 * @returns {Object} Updated state object
 */
export const saveSlot = ({ state }, payload) => {
  if (getActiveSceneReplayContext(state)) {
    throw new Error("Cannot save while a scene replay is active");
  }
  const slotId = payload?.slotId;
  assertValidSlotId(slotId, "saveSlot");
  const { thumbnailImage } = payload;
  const savedAt = payload?.savedAt;
  const storageKey = toSlotStorageKey(slotId);
  const contexts = cloneStateValue(state.contexts);
  contexts?.forEach((context) => {
    ensureReadPointerState(context);
    removeLegacyRollbackBaseline(context.rollback);
    sanitizePersistedRollback(context.rollback, state.projectData);
  });

  const currentState = {
    contexts,
  };

  const saveData = {
    formatVersion: CURRENT_SAVE_FORMAT_VERSION,
    slotId: normalizeStoredSlotId(slotId),
    savedAt: typeof savedAt === "number" ? savedAt : Date.now(),
    image: thumbnailImage,
    state: currentState,
  };

  state.global.saveSlots[storageKey] = saveData;

  state.global.pendingEffects.push(
    {
      name: "saveSlots",
      payload: {
        saveSlots: { ...state.global.saveSlots },
      },
    },
    { name: "render" },
  );
  return state;
};

/**
 * Loads game state from a save slot
 * @param {Object} state - Current state object
 * @param {Object} payload - Action payload
 * @param {number} payload.slotId - Save slot number
 * @returns {Object} Updated state object
 */
export const loadSlot = ({ state }, payload) => {
  if (getActiveSceneReplayContext(state)) {
    throw new Error("Cannot load while a scene replay is active");
  }
  const slotId = payload?.slotId;
  assertValidSlotId(slotId, "loadSlot");
  const storageKey = toSlotStorageKey(slotId);
  const slotData = Object.prototype.hasOwnProperty.call(
    state.global.saveSlots ?? {},
    storageKey,
  )
    ? state.global.saveSlots[storageKey]
    : undefined;
  if (slotData) {
    const normalizedSlot = normalizeLoadedSaveSlot(slotData, state.projectData);

    state.contexts = normalizedSlot.state.contexts;
    state.global.autoMode = false;
    state.global.skipMode = false;
    state.global.dialogueUIHidden = false;
    delete state.global.isDialogueHistoryShowing;
    state.global.nextLineConfig = createDefaultNextLineConfig();
    state.global.overlayStack = [];
    state.global.isLineCompleted = true;
    clearConfirmDialog(state);
    clearFormDrafts(state);
    resetMusicRoomPlayer(state);
    state.global.pendingEffects.push(
      { name: "clearAutoNextTimer" },
      { name: "clearSkipNextTimer" },
      { name: "clearNextLineConfigTimer" },
      {
        name: "render",
      },
    );
  }
  return state;
};

/**
 * Updates the entire projectData with new data
 * @param {Object} state - Current state object
 * @param {Object} payload - Action payload
 * @param {Object} payload.projectData - The new project data to replace existing data
 * @returns {Object} Updated state object
 */
export const updateProjectData = ({ state }, payload) => {
  if (getActiveSceneReplayContext(state)) {
    throw new Error(
      "Cannot update project data while a scene replay is active",
    );
  }
  const { projectData } = payload;

  assertUniqueStoryIds(projectData);
  validateImageGalleryConfig(projectData);
  validateMusicRoomConfig(projectData);
  validateSceneReplayConfig(projectData);
  validateComputedVariableConfigs(projectData?.resources?.variables ?? {});
  resolveProjectRuntimeDefaults(projectData);

  const shouldReconcileAuthoredState =
    hasResolvableInitialProjectPointer(projectData);
  const normalizedContexts = shouldReconcileAuthoredState
    ? state.contexts?.map((context, index) =>
        normalizeLoadedContext(cloneStateValue(context), projectData, index),
      )
    : undefined;
  const normalizedSaveSlots = shouldReconcileAuthoredState
    ? reconcileStoredSaveSlotRollbacks(state.global.saveSlots, projectData)
    : undefined;

  state.projectData = projectData;
  state.global.imageGalleryNavigation = createDefaultImageGalleryNavigation();
  state.global.sceneReplayNavigation = createDefaultSceneReplayNavigation();
  resetMusicRoomPlayer(state);
  if (shouldReconcileAuthoredState) {
    const variableConfigs = projectData?.resources?.variables ?? {};
    const { globalVariablesDefaultValues } = getDefaultVariablesFromProjectData(
      projectData ?? {},
    );
    if (Object.prototype.hasOwnProperty.call(state.global ?? {}, "variables")) {
      state.global.variables = {
        ...globalVariablesDefaultValues,
        ...filterStoredVariables(state.global.variables, variableConfigs, {
          allowedScopes: ["device", "account"],
        }),
      };
    }
    state.contexts = normalizedContexts;
    state.global.saveSlots = normalizedSaveSlots;
  }
  clearConfirmDialog(state);
  clearFormDrafts(state);

  if (
    shouldReconcileAuthoredState &&
    Object.keys(state.global.saveSlots ?? {}).length > 0
  ) {
    state.global.pendingEffects.push({
      name: "saveSlots",
      payload: { saveSlots: { ...state.global.saveSlots } },
    });
  }
  state.global.pendingEffects.push({ name: "render" });
  return state;
};

/**
 * Installs a pre-resolved localization overlay and persists its device-local
 * selection. RouteEngine owns canonical project resolution and supplies the
 * resolved projectData through this internal action payload.
 */
export const updateLocalizationPackage = (
  { state, playbackOwnership },
  payload,
) => {
  const { l10nId, projectData } = payload ?? {};
  if (l10nId !== null && (typeof l10nId !== "string" || l10nId.length === 0)) {
    throw new Error("updateLocalizationPackage requires l10nId or null");
  }
  if (!isRecord(projectData)) {
    throw new Error(
      "updateLocalizationPackage requires resolved projectData internally",
    );
  }

  state.projectData = projectData;
  applyRuntimeValue(state, "localizationPackageId", l10nId);
  queueGlobalRuntimePersistence(state);

  state.global.pendingEffects.push({ name: "clearAutoNextTimer" });
  if (
    state.global.autoMode &&
    state.global.isLineCompleted &&
    !selectActiveInteraction({ state }) &&
    doesAutoModeTimeCurrentLine(state, playbackOwnership)
  ) {
    state.global.pendingEffects.push({
      name: "startAutoNextTimer",
      payload: {
        delay: selectAutoForwardTimerDelay({ state }),
      },
    });
  }
  state.global.pendingEffects.push({ name: "render" });
  return state;
};

/**
 * Jumps to a specific line within a section
 * @param {Object} param - Object containing state and dispatch functions
 * @param {Object} payload - Action payload
 * @param {string} payload.sectionId - The target section ID (optional, defaults to current section)
 * @param {string} payload.lineId - The target line ID to jump to
 * @returns {Object} Updated state object
 */
export const jumpToLine = ({ state }, payload) => {
  const { sectionId, lineId } = payload;

  // if (state.global.nextLineConfig.manual.enabled === false) {
  //   return state;
  // }

  if (!lineId) {
    console.warn("jumpToLine requires lineId parameter");
    return state;
  }

  const lastContext = state.contexts[state.contexts.length - 1];
  if (!lastContext) {
    console.warn("No context available for jumpToLine");
    return state;
  }

  // Use provided sectionId or current sectionId
  const targetSectionId = sectionId || lastContext.pointers.read?.sectionId;

  // Validate section exists (if sectionId is provided)
  if (sectionId) {
    const targetSection = selectSection({ state }, { sectionId });
    if (!targetSection) {
      console.warn(`Section not found: ${sectionId}`);
      return state;
    }
  }

  // Validate line exists in target section
  const targetSection = selectSection(
    { state },
    { sectionId: targetSectionId },
  );
  if (!targetSection?.lines || !Array.isArray(targetSection.lines)) {
    console.warn(`Section ${targetSectionId} has no lines`);
    return state;
  }

  const targetLine = targetSection.lines.find((line) => line.id === lineId);
  if (!targetLine) {
    console.warn(`Line not found: ${lineId} in section ${targetSectionId}`);
    return state;
  }

  const previousInteraction = selectActiveInteraction({ state });
  const readerAdvanceWasAllowed = isReaderAdvanceAllowed(state);
  resetNextLineConfigIfSingleLine(state);

  // Update current pointer to new line
  const pointers = ensureReadPointerState(lastContext);
  pointers.read = {
    sectionId: targetSectionId,
    lineId: lineId,
  };

  const { activeInteraction } = queueEnteredLineEffects(state, pointers.read);
  resumeSkipTimerAfterPause(state, {
    previousInteraction,
    nextInteraction: activeInteraction,
    readerAdvanceWasAllowed,
  });

  return state;
};

export const nextLine = (
  { state, rollbackActionBatchStack, playbackOwnership },
  payload,
) => {
  //const isAutoOrSkip = state.global.autoMode || state.global.skipMode;

  if (!state.global.nextLineConfig.manual.enabled) {
    return state;
  }

  if (state.global.dialogueUIHidden) {
    showDialogueUI({ state, rollbackActionBatchStack });
    return state;
  }

  const activeInteraction = selectActiveInteraction({ state });
  if (
    activeInteraction?.source === CHOICE_INTERACTION_SOURCE &&
    payload?.bypassChoice !== true
  ) {
    return state;
  }
  if (
    activeInteraction?.source === FORM_INTERACTION_SOURCE &&
    payload?._interactionSource !== FORM_INTERACTION_SOURCE
  ) {
    return state;
  }

  // If line is not completed, complete it instantly instead of advancing
  if (!state.global.isLineCompleted) {
    state.global.isLineCompleted = true;
    delete state.global.pendingScreenTransition;
    const activeSceneReplayContext = getActiveSceneReplayContext(state);
    if (activeSceneReplayContext?.sceneReplay.exitOnLineCompleted) {
      exitActiveSceneReplay(state);
      return state;
    }
    const pointer = selectCurrentPointer({ state })?.pointer;
    const sectionId = pointer?.sectionId;
    const lineId = pointer?.lineId;
    if (sectionId && lineId) {
      recordViewedLine(state, { sectionId, lineId });
    }
    const nextLineConfig = state.global.nextLineConfig;
    const section = selectSection({ state }, { sectionId });
    const isLastLine =
      Array.isArray(section?.lines) && section.lines.at(-1)?.id === lineId;
    // A click that only completes the reveal keeps an authored fromStart
    // deadline, as the built-in scheduler does. Any other authored timer is
    // cleared here, and a fromComplete timer restarts from completion below.
    const keepsFromStartTimer =
      !isLastLine &&
      !activeInteraction &&
      nextLineConfig?.auto?.enabled === true &&
      nextLineConfig.auto.trigger === "fromStart";
    if (!keepsFromStartTimer) {
      state.global.pendingEffects.push({ name: "clearNextLineConfigTimer" });
    }

    if (isLastLine) {
      disableNextLineConfigAuto(state);
    } else if (nextLineConfig?.auto?.enabled && !activeInteraction) {
      const trigger = nextLineConfig.auto.trigger;
      // Default trigger is "fromComplete", so start timer if not explicitly "fromStart"
      if (trigger !== "fromStart") {
        state.global.pendingEffects.push({
          name: "nextLineConfigTimer",
          payload: { delay: nextLineConfig.auto.delay },
        });
      }
    }

    // If auto mode is on, continue auto-advancing after the skip. Checked
    // after the last-line handling above, which may turn authored auto off.
    if (
      state.global.autoMode &&
      !activeInteraction &&
      doesAutoModeTimeCurrentLine(state, playbackOwnership)
    ) {
      state.global.pendingEffects.push({
        name: "startAutoNextTimer",
        payload: {
          delay: selectAutoForwardTimerDelay({ state }),
        },
      });
    }

    state.global.pendingEffects.push({ name: "render" });
    return state;
  }

  const activeSceneReplayContext = getActiveSceneReplayContext(state);
  if (activeSceneReplayContext?.sceneReplay.finishOnNextAdvance) {
    exitActiveSceneReplay(state);
    return state;
  }

  const pointer = selectCurrentPointer({ state })?.pointer;
  const sectionId = pointer?.sectionId;
  const section = selectSection({ state }, { sectionId });
  const lastContext = state.contexts[state.contexts.length - 1];

  const lines = section?.lines || [];
  const currentLineIndex = findSectionLineIndex(lines, pointer?.lineId);
  const nextLineIndex = currentLineIndex + 1;

  if (nextLineIndex < lines.length) {
    const nextLine = lines[nextLineIndex];

    // Check if skip mode should stop at unviewed lines
    const skipOnlyViewedLines = !selectRuntimeValueFromState(
      state,
      "skipUnseenText",
    );
    if (state.global.skipMode && skipOnlyViewedLines) {
      const isNextLineViewed = selectIsLineAccountViewed(
        { state },
        {
          sectionId,
          lineId: nextLine.id,
        },
      );

      if (!isNextLineViewed) {
        // Stop skip mode when encountering an unviewed line
        stopSkipMode({ state });
        return state;
      }
    }

    if (lastContext && !lastContext.rollback) {
      ensureRollbackState(lastContext, { compatibilityAnchor: true });
    }

    if (lastContext) {
      const pointers = ensureReadPointerState(lastContext);
      // Mark current line as viewed before moving
      const currentLineId = pointers.read?.lineId;
      if (currentLineId && sectionId) {
        recordViewedLine(state, { sectionId, lineId: currentLineId });
      }

      pointers.read = {
        sectionId,
        lineId: nextLine.id,
      };
    }

    appendRollbackCheckpoint(state, {
      sectionId,
      lineId: nextLine.id,
    });
    const readerAdvanceWasAllowed = isReaderAdvanceAllowed(state);
    resetNextLineConfigIfSingleLine(state);
    const { activeInteraction: nextInteraction } = queueEnteredLineEffects(
      state,
      {
        sectionId,
        lineId: nextLine.id,
      },
    );
    resumeSkipTimerAfterPause(state, {
      previousInteraction: activeInteraction,
      nextInteraction,
      readerAdvanceWasAllowed,
    });
  } else {
    if (getActiveSceneReplayContext(state)) {
      console.warn(
        "Scene replay reached the end of a section without finishSceneReplay; exiting replay.",
      );
      exitActiveSceneReplay(state);
      return state;
    }
    // Reached the end of section, stop auto/skip modes
    if (state.global.autoMode) {
      stopAutoMode({ state });
    }
    if (state.global.skipMode) {
      stopSkipMode({ state });
    }
    disableNextLineConfigAuto(state);
  }

  return state;
};

export const markLineCompleted = ({ state, playbackOwnership }) => {
  // Guard: if already completed, no action needed (prevents duplicate renders)
  if (state.global.isLineCompleted) {
    return state;
  }
  state.global.isLineCompleted = true;
  delete state.global.pendingScreenTransition;
  const activeSceneReplayContext = getActiveSceneReplayContext(state);
  if (activeSceneReplayContext?.sceneReplay.exitOnLineCompleted) {
    exitActiveSceneReplay(state);
    return state;
  }
  const activeInteraction = selectActiveInteraction({ state });

  // If auto mode is on, start the delay timer to advance after completion
  if (
    state.global.autoMode &&
    !activeInteraction &&
    doesAutoModeTimeCurrentLine(state, playbackOwnership)
  ) {
    state.global.pendingEffects.push({
      name: "startAutoNextTimer",
      payload: {
        delay: selectAutoForwardTimerDelay({ state }),
      },
    });
  }

  const pointer = selectCurrentPointer({ state })?.pointer;
  const sectionId = pointer?.sectionId;
  const lineId = pointer?.lineId;
  if (sectionId && lineId) {
    recordViewedLine(state, { sectionId, lineId });
  }

  // If nextLineConfig.auto is enabled with fromComplete trigger, start the timer
  const nextLineConfig = state.global.nextLineConfig;
  if (nextLineConfig?.auto?.enabled && !activeInteraction) {
    const trigger = nextLineConfig.auto.trigger;
    // Default trigger is "fromComplete", so start timer if not explicitly "fromStart"
    if (trigger !== "fromStart") {
      state.global.pendingEffects.push({
        name: "nextLineConfigTimer",
        payload: { delay: nextLineConfig.auto.delay },
      });
    }
  }

  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

/**
 * Transitions to a different section and positions at the first line
 * @param {Object} state - Current state object
 * @param {Object} payload - Action payload
 * @param {string} payload.sectionId - The section ID to transition to
 * @param {boolean} [payload.resetStory] - Reset story-local state before
 *   entering the section, the same as the deprecated resetStoryAtSection
 * @returns {Object} Updated state object
 * @description
 * - Finds target section across all scenes
 * - Positions pointer at first line of target section
 * - Resets line completion state
 * - Triggers render and line action processing
 * - Logs warnings if section or lines not found
 */
export const sectionTransition = ({ state }, payload) => {
  if (payload?.resetStory === true) {
    return resetStoryAtSection({ state }, payload);
  }
  return transitionToSection(state, {
    sectionId: payload?.sectionId,
    screen: payload?.screen,
  });
};

export const nextLineFromSystem = (
  { state, rollbackActionBatchStack, playbackOwnership },
  payload,
) => {
  const isConditionalContinuation = payload?._conditionalContinuation === true;

  if (state.global.dialogueUIHidden && !isConditionalContinuation) {
    showDialogueUI({ state, rollbackActionBatchStack });
    if (
      state.global.autoMode &&
      doesAutoModeTimeCurrentLine(state, playbackOwnership)
    ) {
      state.global.pendingEffects.push({
        name: "startAutoNextTimer",
        payload: { delay: selectAutoForwardTimerDelay({ state }) },
      });
    }
    // Showing the dialogue UI used up this advance. Time the line again, or a
    // line that only advances on its authored timer would never move on.
    // Legacy timers all dispatch this action, so while skip mode can pass the
    // line the skip timer may be the one that fired. Then the authored timer
    // keeps its deadline and skip moves the line on.
    const authoredConfig = getNormalizedAuthoredConfig(state);
    const skipTimerRuns =
      state.global.skipMode === true && isReaderAdvanceAllowed(state);
    if (
      !skipTimerRuns &&
      !selectActiveInteraction({ state }) &&
      doesAuthoredTimerOwnLine(state, playbackOwnership) &&
      (authoredConfig.trigger === "fromStart" ||
        state.global.isLineCompleted === true)
    ) {
      state.global.pendingEffects.push({
        name: "nextLineConfigTimer",
        payload: { delay: state.global.nextLineConfig.auto.delay },
      });
    }
    return state;
  }

  // Automatic progression pauses for blocking interactions. An authored
  // interaction action may carry the same authorization used by nextLine.
  const activeInteraction = selectActiveInteraction({ state });
  if (
    activeInteraction?.source === CHOICE_INTERACTION_SOURCE &&
    payload?.bypassChoice !== true
  ) {
    return state;
  }
  if (
    activeInteraction?.source === FORM_INTERACTION_SOURCE &&
    payload?._interactionSource !== FORM_INTERACTION_SOURCE
  ) {
    return state;
  }
  if (
    activeInteraction &&
    activeInteraction.source !== CHOICE_INTERACTION_SOURCE &&
    activeInteraction.source !== FORM_INTERACTION_SOURCE
  ) {
    return state;
  }

  const activeSceneReplayContext = getActiveSceneReplayContext(state);
  if (activeSceneReplayContext?.sceneReplay.finishOnNextAdvance) {
    if (!state.global.isLineCompleted) {
      activeSceneReplayContext.sceneReplay.exitOnLineCompleted = true;
      return state;
    }
    exitActiveSceneReplay(state);
    return state;
  }

  const pointer = selectCurrentPointer({ state })?.pointer;
  const sectionId = pointer?.sectionId;
  const section = selectSection({ state }, { sectionId });
  const lastContext = state.contexts[state.contexts.length - 1];

  const lines = section?.lines || [];
  const currentLineIndex = findSectionLineIndex(lines, pointer?.lineId);
  const nextLineIndex = currentLineIndex + 1;

  if (nextLineIndex < lines.length) {
    const nextLine = lines[nextLineIndex];

    // Check if skip mode should stop at unviewed lines
    const skipOnlyViewedLines = !selectRuntimeValueFromState(
      state,
      "skipUnseenText",
    );
    if (state.global.skipMode && skipOnlyViewedLines) {
      const isNextLineViewed = selectIsLineAccountViewed(
        { state },
        {
          sectionId,
          lineId: nextLine.id,
        },
      );

      if (!isNextLineViewed) {
        // Stop skip mode when encountering an unviewed line. Skip never
        // advances a line the reader cannot advance, so on such a line this
        // attempt came from the line's own timer and still moves on.
        stopSkipMode({ state });
        if (!isConditionalContinuation && isReaderAdvanceAllowed(state)) {
          return state;
        }
      }
    }

    if (lastContext && !lastContext.rollback) {
      ensureRollbackState(lastContext, { compatibilityAnchor: true });
    }

    if (lastContext) {
      const pointers = ensureReadPointerState(lastContext);
      const currentLineId = pointers.read?.lineId;
      if (currentLineId && sectionId) {
        recordViewedLine(state, { sectionId, lineId: currentLineId });
      }

      pointers.read = {
        sectionId,
        lineId: nextLine.id,
      };
    }

    appendRollbackCheckpoint(state, {
      sectionId,
      lineId: nextLine.id,
    });
    const readerAdvanceWasAllowed = isReaderAdvanceAllowed(state);
    resetNextLineConfigIfSingleLine(state);
    const { activeInteraction: nextInteraction } = queueEnteredLineEffects(
      state,
      {
        sectionId,
        lineId: nextLine.id,
      },
    );
    resumeSkipTimerAfterPause(state, {
      previousInteraction: activeInteraction,
      nextInteraction,
      readerAdvanceWasAllowed,
    });
  } else {
    if (getActiveSceneReplayContext(state)) {
      console.warn(
        "Scene replay reached the end of a section without finishSceneReplay; exiting replay.",
      );
      exitActiveSceneReplay(state);
      return state;
    }
    if (state.global.autoMode) {
      stopAutoMode({ state });
    }
    if (state.global.skipMode) {
      stopSkipMode({ state });
    }
    disableNextLineConfigAuto(state);
  }

  return state;
};

const getActiveFormForPayload = (state, payload = {}) => {
  const activeForm = selectActiveForm({ state });
  if (!activeForm) {
    return null;
  }

  if (payload.formKey && payload.formKey !== activeForm.key) {
    return null;
  }

  if (payload.formId && payload.formId !== activeForm.id) {
    return null;
  }

  return activeForm;
};

const validateFormCommitTarget = (state, field) => {
  if (!field.variableId) {
    throw new Error(`form field "${field.id}" requires variableId`);
  }

  const variableConfig = getOwnProperty(
    state.projectData.resources?.variables,
    field.variableId,
  );
  const scope = variableConfig?.scope;
  const type = variableConfig?.type;

  if (isComputedVariableConfig(variableConfig)) {
    throw new Error(`Cannot update computed variable: ${field.variableId}`);
  }
  if (variableConfig?.readonly === true) {
    throw new Error(`Cannot update readonly variable: ${field.variableId}`);
  }

  validateVariableScope(scope, field.variableId);
  validateVariableOperation(type, "set", field.variableId);
  if (getActiveSceneReplayContext(state) && scope !== "context") {
    throw new Error(
      `Cannot update ${scope}-scoped variable "${field.variableId}" while a scene replay is active`,
    );
  }

  return {
    variableConfig,
    scope,
  };
};

const createSubmittedFormContext = (activeForm, values) => ({
  id: activeForm.id,
  key: activeForm.key,
  valid: true,
  values: cloneStateValue(values),
  fields: cloneStateValue(activeForm.fields),
  fieldList: cloneStateValue(activeForm.fieldList),
});

const completeCurrentLineForSubmittedForm = (state) => {
  if (state.global.isLineCompleted) {
    return;
  }

  state.global.isLineCompleted = true;
  delete state.global.pendingScreenTransition;

  const pointer = selectCurrentPointer({ state })?.pointer;
  const sectionId = pointer?.sectionId;
  const lineId = pointer?.lineId;
  if (sectionId && lineId) {
    recordViewedLine(state, { sectionId, lineId });
  }
};

export const updateFormField = ({ state }, payload = {}) => {
  const activeForm = getActiveFormForPayload(state, payload);
  const fieldId = payload.field;
  if (!activeForm?.fields?.[fieldId]) {
    return state;
  }

  const draft = ensureFormDraft(state, activeForm.key);
  const value = normalizeFormValue(payload.value);
  const field = activeForm.fields[fieldId];
  const error = validateFormFieldValue(field, value);

  draft.values[fieldId] = value;
  draft.touched[fieldId] = true;
  if (error) {
    draft.errors[fieldId] = error;
  } else {
    delete draft.errors[fieldId];
  }

  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

export const submitForm = (
  { state, rollbackActionBatchStack },
  payload = {},
) => {
  const activeForm = getActiveFormForPayload(state, payload);
  if (!activeForm) {
    return {
      submitted: false,
      valid: false,
      reason: "inactive",
    };
  }

  const draft = ensureFormDraft(state, activeForm.key);
  draft.submitted = true;

  const storedValues = {};
  const errors = {};
  Object.entries(activeForm.fields).forEach(([fieldId, field]) => {
    const value = Object.prototype.hasOwnProperty.call(draft.values, fieldId)
      ? draft.values[fieldId]
      : field.value;
    const error = validateFormFieldValue(field, value);
    draft.touched[fieldId] = true;
    if (error) {
      errors[fieldId] = error;
    }

    storedValues[fieldId] = normalizeFormStoredValue(field, value);
  });

  draft.errors = errors;

  if (Object.keys(errors).length > 0) {
    state.global.pendingEffects.push({
      name: "render",
    });
    return {
      submitted: true,
      valid: false,
      errors: cloneStateValue(errors),
      form: {
        id: activeForm.id,
        key: activeForm.key,
        values: cloneStateValue(storedValues),
      },
    };
  }

  const lastContext = state.contexts[state.contexts.length - 1];
  if (lastContext?.rollback?.isRestoring) {
    return {
      submitted: false,
      valid: false,
      reason: "restoring",
    };
  }

  let contextVariableModified = false;
  const globalUpdates = [];
  const contextOperations = [];

  Object.entries(activeForm.fields).forEach(([fieldId, field]) => {
    const { scope } = validateFormCommitTarget(state, field);
    const target =
      scope === "context" ? lastContext.variables : state.global.variables;
    const value = storedValues[fieldId];

    target[field.variableId] = applyVariableOperation(
      target[field.variableId],
      "set",
      value,
    );

    if (scope === "context") {
      contextVariableModified = true;
      contextOperations.push({
        variableId: field.variableId,
        op: "set",
        value,
      });
    }

    if (scope === "device" || scope === "account") {
      globalUpdates.push({
        scope,
        path: `variables.${field.variableId}`,
        op: "set",
        value: cloneStateValue(target[field.variableId]),
      });
    }
  });

  if (contextVariableModified) {
    recordRollbackAction(
      state,
      "updateVariable",
      {
        id: "submitForm",
        operations: contextOperations,
      },
      rollbackActionBatchStack,
    );
  }

  queueScopedDataPersistence(state, globalUpdates);

  const formContext = createSubmittedFormContext(activeForm, storedValues);
  completeCurrentLineForSubmittedForm(state);
  delete state.global.formDrafts[activeForm.key];
  state.global.pendingEffects.push({
    name: "render",
  });

  return {
    submitted: true,
    valid: true,
    form: formContext,
  };
};

export const cancelForm = ({ state }, payload = {}) => {
  const activeForm = getActiveFormForPayload(state, payload);
  if (!activeForm) {
    return {
      cancelled: false,
      reason: "inactive",
    };
  }

  delete state.global.formDrafts?.[activeForm.key];
  state.global.pendingEffects.push({
    name: "render",
  });

  return {
    cancelled: true,
    form: {
      id: activeForm.id,
      key: activeForm.key,
      values: cloneStateValue(activeForm.values),
      fields: cloneStateValue(activeForm.fields),
      fieldList: cloneStateValue(activeForm.fieldList),
    },
  };
};

export const updateVariable = (
  { state, rollbackActionBatchStack },
  payload,
) => {
  const { id, operations = [] } = payload;

  // Validate required id field
  if (!id) {
    throw new Error("updateVariable requires an id field");
  }
  if (typeof id !== "string" || !/^[a-zA-Z0-9]+$/.test(id)) {
    throw new Error(`updateVariable id must be alphanumeric, got: "${id}"`);
  }

  const lastContext = state.contexts[state.contexts.length - 1];
  if (lastContext?.rollback?.isRestoring) {
    return state;
  }

  // Track which scopes are modified
  let contextVariableModified = false;
  const globalUpdates = [];
  const contextOperations = [];

  operations.forEach(({ variableId, op, value, roundTo }) => {
    const variableConfig = getOwnProperty(
      state.projectData.resources?.variables,
      variableId,
    );
    const scope = variableConfig?.scope;
    const type = variableConfig?.type;

    if (isComputedVariableConfig(variableConfig)) {
      throw new Error(`Cannot update computed variable: ${variableId}`);
    }
    if (variableConfig?.readonly === true) {
      throw new Error(`Cannot update readonly variable: ${variableId}`);
    }

    // Use pure helpers for validation
    validateVariableScope(scope, variableId);
    validateVariableOperation(type, op, variableId);
    validateVariableOperationValue(type, op, value, variableId, { roundTo });
    if (getActiveSceneReplayContext(state) && scope !== "context") {
      throw new Error(
        `Cannot update ${scope}-scoped variable "${variableId}" while a scene replay is active`,
      );
    }

    const target =
      scope === "context" ? lastContext.variables : state.global.variables;

    if (scope === "context") {
      contextVariableModified = true;
      const contextOperation = { variableId, op, value };
      if (roundTo !== undefined) {
        contextOperation.roundTo = roundTo;
      }
      contextOperations.push(contextOperation);
    }

    // Use pure helper to apply operation
    target[variableId] = applyVariableOperation(target[variableId], op, value, {
      roundTo,
    });

    if (scope === "device" || scope === "account") {
      globalUpdates.push({
        scope,
        path: `variables.${variableId}`,
        op: "set",
        value: cloneStateValue(target[variableId]),
      });
    }
  });

  if (contextVariableModified) {
    recordRollbackAction(
      state,
      "updateVariable",
      {
        id,
        operations: contextOperations,
      },
      rollbackActionBatchStack,
    );
  }

  queueScopedDataPersistence(state, globalUpdates);

  state.global.pendingEffects.push({
    name: "render",
  });
  return state;
};

const replayStoreActionForRollback = (action) => (state, payload) =>
  action({ state }, payload);

const buildRollbackConditionContext = (state) => ({
  variables: selectVariablesWithComputedValues({
    variables: {
      ...(state.global?.variables ?? {}),
      ...(getCurrentContext(state)?.variables ?? {}),
    },
    runtime: selectRuntimeFromState(state),
    variableConfigs: state.projectData.resources?.variables ?? {},
    eager: false,
  }),
  runtime: selectRuntimeFromState(state),
});

const assertRollbackConditionalPayload = (payload) => {
  if (!isRecord(payload)) {
    throw new Error("conditional action payload must be an object");
  }

  if (!Array.isArray(payload.branches)) {
    throw new Error("conditional action requires branches array");
  }

  if (payload.branches.length === 0) {
    throw new Error("conditional action requires at least one branch");
  }
};

const assertRollbackConditionalBranch = (branch, index, branchCount) => {
  if (!isRecord(branch)) {
    throw new Error(`conditional branch at index ${index} must be an object`);
  }

  if (!isRecord(branch.actions)) {
    throw new Error(
      `conditional branch at index ${index} requires actions object`,
    );
  }

  if (
    !Object.prototype.hasOwnProperty.call(branch, "when") &&
    index !== branchCount - 1
  ) {
    throw new Error("conditional else branch must be the last branch");
  }
};

const replayRollbackConditionalAction = (
  state,
  payload,
  replayContext,
  actionPath,
) => {
  assertRollbackConditionalPayload(payload);

  for (let index = 0; index < payload.branches.length; index += 1) {
    const branch = payload.branches[index];
    assertRollbackConditionalBranch(branch, index, payload.branches.length);

    const hasCondition = Object.prototype.hasOwnProperty.call(branch, "when");
    if (
      hasCondition &&
      !evaluateRouteCondition(branch.when, {
        ...buildRollbackConditionContext(state),
        ...(replayContext?.bindings ?? {}),
      })
    ) {
      continue;
    }

    replayRollbackActionEntries(state, branch.actions, replayContext, [
      ...actionPath,
      "branches",
      String(index),
      "actions",
    ]);
    return;
  }
};

const replayRollbackRandomAction = (
  state,
  payload,
  replayContext,
  actionPath,
) => {
  const checkpoint = replayContext?.checkpoint;
  if (checkpoint?.randomOutcomeVersion !== RANDOM_OUTCOME_VERSION) {
    // Historical checkpoints predate random outcome persistence. Treat their
    // random actions as no-ops instead of producing a different state.
    return;
  }
  const path = actionPath.join(".");
  const randomOutcomeOrdinals = replayContext.randomOutcomeOrdinals;
  const ordinal = randomOutcomeOrdinals.get(path) ?? 0;
  randomOutcomeOrdinals.set(path, ordinal + 1);
  const outcome = checkpoint.randomOutcomes?.find(
    (candidate) => candidate.path === path && candidate.ordinal === ordinal,
  );
  if (!outcome) {
    // A versioned checkpoint can legitimately contain a path that was not
    // reached because an enclosing conditional selected another branch.
    return;
  }
  if (payload?.distribution?.type !== outcome.type) {
    throw new Error(
      `recorded random outcome type does not match canonical action at ${path}`,
    );
  }

  const result = validateRandomResult(
    cloneStateValue(outcome.result),
    outcome.type,
  );

  const nestedActions =
    payload.distribution.outcomes?.[result.outcomeIndex]?.actions;
  if (!isRecord(nestedActions)) {
    throw new Error(
      `recorded random outcome does not match canonical action at ${path}`,
    );
  }
  replayRollbackActionEntries(state, nestedActions, replayContext, [
    ...actionPath,
    "distribution",
    "outcomes",
    String(result.outcomeIndex),
    "actions",
  ]);
};

// Replays a line's updateVariable action. A random operation sets the value
// that was recorded when the line ran. One with no recorded roll changes
// nothing: it was not reached, or it wrote a variable that rollback does not
// restore.
const replayRollbackUpdateVariableAction = (
  state,
  payload,
  replayContext,
  actionPath = [],
) => {
  const operations = payload?.operations;
  if (
    !Array.isArray(operations) ||
    !operations.some((operation) => operation?.op === RANDOM_VARIABLE_OPERATION)
  ) {
    applyRollbackCheckpointUpdateVariable(state, payload);
    return;
  }

  const checkpoint = replayContext?.checkpoint;
  const hasOutcomes =
    checkpoint?.randomOutcomeVersion === RANDOM_OUTCOME_VERSION;
  const resolvedOperations = operations.flatMap((operation, index) => {
    if (operation?.op !== RANDOM_VARIABLE_OPERATION) {
      return [operation];
    }
    if (!hasOutcomes) {
      return [];
    }
    const path = [...actionPath, "operations", String(index)].join(".");
    const randomOutcomeOrdinals = replayContext.randomOutcomeOrdinals;
    const ordinal = randomOutcomeOrdinals.get(path) ?? 0;
    randomOutcomeOrdinals.set(path, ordinal + 1);
    const outcome = checkpoint.randomOutcomes?.find(
      (candidate) => candidate.path === path && candidate.ordinal === ordinal,
    );
    if (!outcome) {
      return [];
    }
    const recorded = selectRecordedRandomVariableValue(
      operation,
      validateRandomResult(cloneStateValue(outcome.result), outcome.type),
      state.projectData.resources?.variables,
    );
    if (!recorded) {
      throw new Error(
        `recorded random outcome does not match canonical action at ${path}`,
      );
    }
    return [
      { variableId: operation.variableId, op: "set", value: recorded.value },
    ];
  });

  applyRollbackCheckpointUpdateVariable(state, {
    ...payload,
    operations: resolvedOperations,
  });
};

const ROLLBACK_ACTION_DEFINITIONS = {
  conditional: {
    replayLine: replayRollbackConditionalAction,
  },
  random: {
    replayLine: replayRollbackRandomAction,
  },
  updateVariable: {
    recordSources: [ROLLBACK_ACTION_SOURCE_INTERACTION],
    replayLine: replayRollbackUpdateVariableAction,
    replayRecorded: applyRollbackCheckpointUpdateVariable,
    persistInSaveSlot: true,
  },
  setNextLineConfig: {
    replayLine: replayStoreActionForRollback(setNextLineConfig),
  },
  setSaveLoadPagination: {
    recordSources: [ROLLBACK_ACTION_SOURCE_INTERACTION],
    replayLine: replayStoreActionForRollback(setSaveLoadPagination),
    replayRecorded: replayStoreActionForRollback(setSaveLoadPagination),
    persistInSaveSlot: true,
  },
  incrementSaveLoadPagination: {
    recordSources: [ROLLBACK_ACTION_SOURCE_INTERACTION],
    replayLine: replayStoreActionForRollback(incrementSaveLoadPagination),
    replayRecorded: replayStoreActionForRollback(incrementSaveLoadPagination),
    persistInSaveSlot: true,
  },
  decrementSaveLoadPagination: {
    recordSources: [ROLLBACK_ACTION_SOURCE_INTERACTION],
    replayLine: replayStoreActionForRollback(decrementSaveLoadPagination),
    replayRecorded: replayStoreActionForRollback(decrementSaveLoadPagination),
    persistInSaveSlot: true,
  },
  setMenuPage: {
    recordSources: [ROLLBACK_ACTION_SOURCE_INTERACTION],
    replayLine: replayStoreActionForRollback(setMenuPage),
    replayRecorded: replayStoreActionForRollback(setMenuPage),
    persistInSaveSlot: true,
  },
  setMenuEntryPoint: {
    recordSources: [ROLLBACK_ACTION_SOURCE_INTERACTION],
    replayLine: replayStoreActionForRollback(setMenuEntryPoint),
    replayRecorded: replayStoreActionForRollback(setMenuEntryPoint),
    persistInSaveSlot: true,
  },
  finishSceneReplay: {
    replayLine: replayStoreActionForRollback(finishSceneReplay),
  },
};

const getRollbackActionDefinition = (actionType) =>
  ROLLBACK_ACTION_DEFINITIONS[actionType] ?? null;

const shouldPersistRollbackActionType = (actionType) =>
  getRollbackActionDefinition(actionType)?.persistInSaveSlot === true;

const shouldRecordRollbackActionType = (actionType, source) => {
  const recordSources = getRollbackActionDefinition(actionType)?.recordSources;
  return Array.isArray(recordSources) && recordSources.includes(source);
};

const replayRecordedRollbackAction = (state, actionType, payload) => {
  getRollbackActionDefinition(actionType)?.replayRecorded?.(state, payload);
};

const replayRollbackLineAction = (
  state,
  actionType,
  payload,
  replayContext,
  actionPath,
) => {
  const definition = getRollbackActionDefinition(actionType);
  if (!definition?.replayLine) {
    return;
  }
  if (actionType === "conditional" || actionType === "random") {
    definition.replayLine(state, payload, replayContext, actionPath);
    return;
  }

  const bindings = replayContext?.bindings ?? {};
  const processedPayload = processActionTemplates(
    { [actionType]: payload },
    { ...buildRollbackConditionContext(state), ...bindings },
  )[actionType];
  definition.replayLine(state, processedPayload, replayContext, actionPath);
};

const replayRollbackActionEntries = (
  state,
  actions,
  replayContext,
  basePath,
) => {
  const orderedEntries = orderActionEntries(actions);
  assertUnambiguousNavigationActions(orderedEntries);

  for (const [actionType, actionPayload] of orderedEntries) {
    replayRollbackLineAction(state, actionType, actionPayload, replayContext, [
      ...basePath,
      actionType,
    ]);
  }
};

const isRollbackCheckpointReturnable = (checkpoint) =>
  checkpoint?.returnable !== false;

const resolveRollbackCheckpointIndexByOffset = (rollback, offset) => {
  if (offset >= 0) {
    return rollback.currentIndex + offset;
  }

  let remaining = Math.abs(offset);

  for (let index = rollback.currentIndex - 1; index >= 0; index -= 1) {
    if (!isRollbackCheckpointReturnable(rollback.timeline[index])) {
      continue;
    }

    remaining -= 1;
    if (remaining === 0) {
      return index;
    }
  }

  return -1;
};

/**
 * Selects a line ID by relative offset from the active rollback timeline.
 *
 * @param {Object} state - Current state object
 * @param {Object} payload - Selector payload
 * @param {number} payload.offset - Relative offset (negative = back, positive = forward)
 * @returns {Object|null} { sectionId, lineId } or null if out of bounds
 *
 * @example
 * // Go back one line
 * const target = selectLineIdByOffset({ state }, { offset: -1 });
 * // target = { sectionId: "story", lineId: "line3" } or null if at first line
 */
export const selectLineIdByOffset = ({ state }, payload) => {
  const { offset } = payload;

  if (offset === undefined || typeof offset !== "number") {
    console.warn("selectLineIdByOffset requires a numeric offset");
    return null;
  }

  const lastContext = state.contexts[state.contexts.length - 1];
  if (!lastContext) {
    return null;
  }

  const rollback = lastContext.rollback;
  if (
    !Array.isArray(rollback?.timeline) ||
    typeof rollback?.currentIndex !== "number"
  ) {
    return null;
  }

  const targetIndex = resolveRollbackCheckpointIndexByOffset(rollback, offset);
  if (targetIndex < 0 || targetIndex >= rollback.timeline.length) {
    return null;
  }

  const targetLine = rollback.timeline[targetIndex];
  return {
    sectionId: targetLine.sectionId,
    lineId: targetLine.lineId,
  };
};

/**
 * Checks if rollback is possible (not at the first rollback checkpoint).
 * Used for UI to conditionally enable/disable back button.
 *
 * @param {Object} state - Current state object
 * @returns {boolean} True if rollback is possible, false otherwise
 */
export const selectCanRollback = ({ state }) => {
  const target = selectLineIdByOffset({ state }, { offset: -1 });
  return target !== null;
};

/**
 * Rolls back by a relative offset from the current rollback checkpoint.
 *
 * @param {Object} state - Current state object
 * @param {Object} payload - Action payload
 * @param {number} [payload.offset=-1] - Negative offset (defaults to -1)
 * @returns {Object} Updated state object (unchanged if out of bounds)
 * @throws {Error} If offset is not negative
 *
 * @example
 * // Go back one line (default)
 * engine.handleAction("rollbackByOffset", {});
 * // Go back two lines
 * engine.handleAction("rollbackByOffset", { offset: -2 });
 */
export const rollbackByOffset = ({ state }, payload) => {
  const { offset = -1 } = payload;

  if (offset >= 0) {
    throw new Error("rollbackByOffset requires a negative offset");
  }

  const lastContext = state.contexts?.[state.contexts.length - 1];
  if (!lastContext) {
    return state;
  }

  const rollback = ensureRollbackState(lastContext, {
    compatibilityAnchor: !lastContext.rollback,
  });
  const targetIndex = resolveRollbackCheckpointIndexByOffset(rollback, offset);
  if (targetIndex < 0 || targetIndex >= rollback.timeline.length) {
    return state;
  }

  return restoreRollbackCheckpoint(state, targetIndex);
};

/**
 * Rolls back to a specific line using the active rollback timeline.
 *
 * @param {Object} state - Current state object
 * @param {Object} payload - Action payload
 * @param {string} payload.sectionId - The section ID to rollback within
 * @param {string} payload.lineId - The target line ID to rollback to
 * @returns {Object} Updated state object
 */
export const rollbackToLine = ({ state }, payload) => {
  const { sectionId, lineId } = payload;

  const lastContext = state.contexts[state.contexts.length - 1];
  if (!lastContext) {
    throw new Error("No context available for rollbackToLine");
  }

  const rollback = ensureRollbackState(lastContext, {
    compatibilityAnchor: !lastContext.rollback,
  });
  const visibleTimeline = rollback.timeline.slice(0, rollback.currentIndex + 1);
  const targetLineIndex = visibleTimeline.findLastIndex(
    (checkpoint) =>
      checkpoint.sectionId === sectionId && checkpoint.lineId === lineId,
  );

  if (targetLineIndex === -1) {
    throw new Error(
      `Line ${lineId} not found in section ${sectionId} rollback timeline`,
    );
  }

  if (targetLineIndex === rollback.currentIndex) {
    return state;
  }

  return restoreRollbackCheckpoint(state, targetLineIndex);
};

const createPlaybackOwnership = () => ({
  lineEntryId: 1,
  rollbackCheckpointLineEntryId: 1,
  autoSessionId: 0,
  skipSessionId: 0,
  rollbackAuthoredSuppression: null,
});

const incrementPlaybackIdentity = (playbackOwnership, fieldName) => {
  const currentValue = playbackOwnership[fieldName];
  if (!Number.isSafeInteger(currentValue) || currentValue < 0) {
    throw new RangeError(`Internal playback ${fieldName} is invalid`);
  }
  if (currentValue === Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`Internal playback ${fieldName} is exhausted`);
  }
  playbackOwnership[fieldName] = currentValue + 1;
  return playbackOwnership[fieldName];
};

const selectPlaybackPointer = (state) => {
  const context = state.contexts?.[state.contexts.length - 1];
  return context?.pointers?.read ?? null;
};

const selectPlaybackRollbackIndex = (state) => {
  const context = state.contexts?.[state.contexts.length - 1];
  return Number.isInteger(context?.rollback?.currentIndex)
    ? context.rollback.currentIndex
    : null;
};

const isSamePlaybackPointer = (left, right) =>
  left?.sectionId === right?.sectionId && left?.lineId === right?.lineId;

const getNormalizedAuthoredConfig = (state) => {
  const auto = state.global?.nextLineConfig?.auto;
  if (auto?.enabled !== true) {
    return { enabled: false };
  }
  return {
    enabled: true,
    trigger: auto.trigger === "fromStart" ? "fromStart" : "fromComplete",
    delayMs: auto.delay ?? 1000,
  };
};

const getNormalizedAuthoredConfigKey = (state) =>
  JSON.stringify(getNormalizedAuthoredConfig(state));

const didInstallPlaybackLineOccurrence = ({
  actionName,
  args,
  state,
  previousState,
}) => {
  const previousPointer = selectPlaybackPointer(previousState);
  const nextPointer = selectPlaybackPointer(state);
  if (!isSamePlaybackPointer(previousPointer, nextPointer)) {
    return true;
  }

  if (previousState.contexts?.length !== state.contexts?.length) {
    return true;
  }

  if (
    (actionName === "rollbackByOffset" || actionName === "rollbackToLine") &&
    selectPlaybackRollbackIndex(previousState) !==
      selectPlaybackRollbackIndex(state)
  ) {
    return true;
  }

  const payload = args[0] ?? {};
  if (actionName === "jumpToLine") {
    const targetSectionId = payload.sectionId ?? previousPointer?.sectionId;
    return (
      typeof payload.lineId === "string" &&
      nextPointer?.sectionId === targetSectionId &&
      nextPointer?.lineId === payload.lineId &&
      state.global.isLineCompleted === false
    );
  }

  if (
    actionName === "sectionTransition" ||
    actionName === "resetStoryAtSection"
  ) {
    const targetSection = findSectionInProjectData(
      state.projectData,
      payload.sectionId,
    ).section;
    const targetLineId = getSectionTransitionEntryLine(targetSection)?.id;
    return (
      typeof targetLineId === "string" &&
      nextPointer?.sectionId === payload.sectionId &&
      nextPointer?.lineId === targetLineId &&
      state.global.isLineCompleted === false
    );
  }

  if (actionName === "loadSlot") {
    const slotId = payload.slotId;
    return Object.prototype.hasOwnProperty.call(
      previousState.global?.saveSlots ?? {},
      toSlotStorageKey(slotId),
    );
  }

  return false;
};

const updatePlaybackOwnership = ({
  actionName,
  args,
  state,
  transactionalMetadata: playbackOwnership,
  previousState,
}) => {
  const enteredLine = didInstallPlaybackLineOccurrence({
    actionName,
    args,
    state,
    previousState,
  });

  if (enteredLine) {
    const lineEntryId = incrementPlaybackIdentity(
      playbackOwnership,
      "lineEntryId",
    );
    // A no-click line's authored timer is its only way forward, so rollback
    // leaves that timer running.
    if (
      (actionName === "rollbackByOffset" || actionName === "rollbackToLine") &&
      isReaderAdvanceAllowed(state)
    ) {
      playbackOwnership.rollbackAuthoredSuppression = {
        lineEntryId,
        configKey: getNormalizedAuthoredConfigKey(state),
      };
    } else {
      playbackOwnership.rollbackAuthoredSuppression = null;
    }
    playbackOwnership.rollbackCheckpointLineEntryId =
      actionName === "jumpToLine" ? null : lineEntryId;
  }

  const restoredReplayCaller =
    (previousState.contexts?.length ?? 0) > (state.contexts?.length ?? 0);
  const previousInteraction =
    actionName === "startAutoMode" || actionName === "startSkipMode"
      ? selectActiveInteraction({ state: previousState })
      : null;
  const acceptedAutoStart =
    state.global.autoMode === true &&
    ((actionName === "startAutoMode" && !previousInteraction) ||
      (actionName === "toggleAutoMode" &&
        previousState.global.autoMode !== true) ||
      (restoredReplayCaller && previousState.global.autoMode !== true));
  if (acceptedAutoStart) {
    incrementPlaybackIdentity(playbackOwnership, "autoSessionId");
  }

  const acceptedSkipStart =
    state.global.skipMode === true &&
    ((actionName === "startSkipMode" && !previousInteraction) ||
      (actionName === "toggleSkipMode" &&
        previousState.global.skipMode !== true) ||
      (restoredReplayCaller && previousState.global.skipMode !== true));
  if (acceptedSkipStart) {
    incrementPlaybackIdentity(playbackOwnership, "skipSessionId");
  }
};

const finalizePlaybackOwnership = ({
  state,
  transactionalMetadata: playbackOwnership,
}) => {
  const suppression = playbackOwnership.rollbackAuthoredSuppression;
  if (
    suppression &&
    (suppression.lineEntryId !== playbackOwnership.lineEntryId ||
      suppression.configKey !== getNormalizedAuthoredConfigKey(state))
  ) {
    playbackOwnership.rollbackAuthoredSuppression = null;
  }
};

const selectDesiredPlaybackTimers = ({ state, playbackOwnership }) => {
  const activeInteraction = selectActiveInteraction({ state });
  const lineEntryId = playbackOwnership.lineEntryId;
  const readerAdvanceAllowed = isReaderAdvanceAllowed(state);
  const authoredConfig = getNormalizedAuthoredConfig(state);
  // The authored timer owns a line it will time. Rollback suppression stops
  // that timer, so auto mode times the restored line instead.
  const authoredOwnsLine = doesAuthoredTimerOwnLine(state, playbackOwnership);
  const autoEligible =
    !activeInteraction &&
    state.global.autoMode === true &&
    state.global.isLineCompleted === true &&
    readerAdvanceAllowed &&
    !authoredOwnsLine;
  const skipEligible =
    !activeInteraction &&
    state.global.skipMode === true &&
    readerAdvanceAllowed;
  const authoredEligible =
    !activeInteraction &&
    authoredOwnsLine &&
    (authoredConfig.trigger === "fromStart" ||
      state.global.isLineCompleted === true);
  const autoContentKey = autoEligible
    ? selectCurrentLineAutoForwardText(state)
    : null;

  return {
    auto: autoEligible
      ? {
          owner: {
            sessionId: playbackOwnership.autoSessionId,
            lineEntryId,
          },
          delayMs: estimateAutoForwardDelay({
            text: autoContentKey,
            baseDelay: selectRuntimeValueFromState(state, "autoForwardDelay"),
            speed: selectRuntimeValueFromState(state, "autoForwardSpeed"),
          }),
          contentKey: autoContentKey,
        }
      : null,
    skip: skipEligible
      ? {
          owner: {
            sessionId: playbackOwnership.skipSessionId,
          },
          delayMs: 80,
        }
      : null,
    authored: authoredEligible
      ? {
          owner: { lineEntryId },
          delayMs: authoredConfig.delayMs,
          trigger: authoredConfig.trigger,
        }
      : null,
  };
};

const selectPlaybackLineEntryId = ({ playbackOwnership }) =>
  playbackOwnership.lineEntryId;

/**************************
 * Store Export
 *************************/

// Export the store using createStore from util.js
export const createSystemStore = (initialState, options = {}) => {
  const _initialState = createInitialState(initialState);
  const rollbackActionBatchStack = [];
  const createPlaybackOwnershipForStore =
    options.createPlaybackOwnership ?? createPlaybackOwnership;
  if (typeof createPlaybackOwnershipForStore !== "function") {
    throw new TypeError("createPlaybackOwnership must be a function");
  }

  // Gather all selectors and actions for the store
  const selectorsAndActions = {
    // Selectors
    selectPendingEffects,
    selectSkipMode,
    selectAutoMode,
    selectIsChoiceVisible,
    selectIsFormVisible,
    selectActiveInteraction,
    selectActiveForm,
    selectDialogueUIHidden,
    selectDialogueHistory,
    selectConfirmDialog,
    selectIsLineAccountViewed,
    selectIsResourceAccountViewed,
    selectImageGalleryConfig,
    selectImageGallery,
    selectMusicRoomConfig,
    selectMusicRoom,
    selectSceneReplayConfig,
    selectSceneReplay,
    selectIsSceneReplayActive,
    selectActiveSceneReplayEntry,
    selectNextLineConfig,
    selectSystemState,
    selectBgmResources,
    selectBgmPlaybackContext,
    selectSceneIdForSection,
    selectAchievements,
    selectAchievement,
    selectSaveSlotMap,
    selectSaveSlots,
    selectSaveSlot,
    selectLocalizationPackages,
    selectRuntime,
    selectRuntimeValue,
    selectAllVariables,
    selectCurrentPointer,
    selectSection,
    selectCurrentLine,
    selectPresentationState,
    selectAutoForwardTimerDelay,
    selectPresentationChanges,
    selectSectionLineChanges,
    selectSaveSlotPage,
    selectCurrentPageSlots,
    selectRenderState,
    selectOverlayStack,
    selectLineIdByOffset,
    selectCanRollback,
    selectRollbackCursor,
    selectDesiredPlaybackTimers,
    selectPlaybackLineEntryId,

    // Actions
    startAutoMode,
    stopAutoMode,
    toggleAutoMode,
    startSkipMode,
    stopSkipMode,
    toggleSkipMode,
    showDialogueUI,
    hideDialogueUI,
    toggleDialogueUI,
    setDialogueTextSpeed,
    setAutoForwardDelay,
    setAutoForwardSpeed,
    setSkipUnseenText,
    setSkipTransitionsAndAnimations,
    setSoundVolume,
    setMusicVolume,
    setMuteAll,
    setSaveLoadPagination,
    incrementSaveLoadPagination,
    decrementSaveLoadPagination,
    setMenuPage,
    setMenuEntryPoint,
    showConfirmDialog,
    hideConfirmDialog,
    resetStoryAtSection,
    clearPendingEffects,
    appendPendingEffect,
    completeAchievement,
    setAchievementProgress,
    beginRollbackActionBatch,
    endRollbackActionBatch,
    ensureRandomReplayOccurrence,
    recordRandomOutcome,
    markRollbackCheckpointTransient,
    markSavedRollbackCheckpointTransient,
    recordCurrentDialogueHistory,
    addViewedLine,
    addViewedResource,
    recordViewedPresentationResources,
    showImageGalleryVariant,
    moveToPreviousImageGalleryVariant,
    moveToNextImageGalleryVariant,
    clearImageGallerySelection,
    moveToImageGalleryPage,
    moveToNextImageGalleryPage,
    moveToPreviousImageGalleryPage,
    playMusicRoomTrack,
    playMusicRoom,
    pauseMusicRoom,
    stopMusicRoom,
    seekMusicRoom,
    playPreviousMusicRoomTrack,
    playNextMusicRoomTrack,
    clearMusicRoomSelection,
    moveToMusicRoomPage,
    moveToNextMusicRoomPage,
    moveToPreviousMusicRoomPage,
    musicRoomSoundReady,
    musicRoomSoundProgress,
    musicRoomSoundComplete,
    musicRoomSoundError,
    startSceneReplay,
    finishSceneReplay,
    exitSceneReplay,
    moveToSceneReplayPage,
    moveToNextSceneReplayPage,
    moveToPreviousSceneReplayPage,
    setNextLineConfig,
    saveSlot,
    loadSlot,
    updateProjectData,
    updateLocalizationPackage,
    sectionTransition,
    jumpToLine,
    nextLine,
    markLineCompleted,
    rollbackToLine,
    rollbackByOffset,
    pushOverlay,
    popOverlay,
    replaceLastOverlay,
    clearOverlays,
    updateFormField,
    submitForm,
    cancelForm,
    updateVariable,
    nextLineFromSystem,
  };

  return createStore(_initialState, selectorsAndActions, {
    createTransactionalMetadata: createPlaybackOwnershipForStore,
    updateTransactionalMetadata: updatePlaybackOwnership,
    finalizeTransactionalMetadata: finalizePlaybackOwnership,
    transformActionFirstArgument: (state, playbackOwnership) => {
      return { state, rollbackActionBatchStack, playbackOwnership };
    },
    transformSelectorFirstArgument: (state, playbackOwnership) => {
      return { state, playbackOwnership };
    },
  });
};
