# Route Engine Concepts

route-engine is a state-driven visual novel engine that follows a unidirectional data flow architecture.

## Core Pattern: Unidirectional Data Flow

The engine follows a strict **State → View → Action** cycle:

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│   ┌──────────────┐    ┌──────────────┐    ┌─────────────┐  │
│   │    State     │───▶│     View     │───▶│   Action    │  │
│   │ (systemState)│    │(route-graphics)   │   (events)  │  │
│   └──────────────┘    └──────────────┘    └─────────────┘  │
│          ▲                                       │          │
│          │                                       │          │
│          └───────────────────────────────────────┘          │
│                    systemStore actions                      │
│                    update the state                         │
└─────────────────────────────────────────────────────────────┘
```

1. **State (systemState)**: The single source of truth. Contains all runtime data including pointers, variables, and configuration.

2. **View (route-graphics)**: Renders the current state. The view is a pure function of state - given the same state, it always produces the same output.

3. **Action/Events**: User interactions (clicks, key presses) or system events (timers) trigger actions. Actions are processed by systemStore action functions.

4. **systemStore Actions**: These functions receive the current state, apply mutations (via Immer), and produce the next state. The cycle then repeats.

This pattern ensures:

- **Predictability**: State changes only through defined actions
- **Debuggability**: You can inspect any state and understand what the view should show
- **Testability**: Each part can be tested in isolation

## Architecture Overview

```mermaid
flowchart TD
    Start([Start]) --> projectData[projectData]
    projectData --> systemState[systemState]

    projectData --> constructPresentationState[[constructPresentationState]]
    systemState --> constructPresentationState
    constructPresentationState --> presentationState[presentationState]

    presentationState --> constructRenderState[[constructRenderState]]
    projectData --> constructRenderState
    systemState --> constructRenderState
    constructRenderState --> renderState[renderState]

    renderState --> renderer[renderer]
    user[user] --> renderer
    renderer --> user
    renderer --> action[[action]]
    action --> sideEffect[sideEffect]
    action --> systemState
    sideEffect --> renderer
```

## Core Data Structures

### Project Data

Static, read-only data that defines the visual novel content:

- **config**: Optional project-level engine configuration. `runtimeDefaults`
  defines initial device preferences for text and auto speed, auto delay,
  skip behavior, animation skipping, audio volumes, and mute state. Saved
  device preferences override these defaults field by field.
- **resources**: Images, videos, spritesheets, particles, audio, animations, transforms, layouts, characters, fonts, colors, and `textStyles`
  - Runtime-selectable, patch-based localization is supported through optional L10n packages. Packages can replace presentation actions and dialogue content, patch scene names, and add or replace supported resource items. The current contract and remaining coverage are documented in [L10n.md](./L10n.md).
  - Computed variables are derived read-only values declared under `resources.variables[*].computed`; their authored interface is documented in `docs/ComputedVariables.md`
  - Achievements are stable, platform-agnostic definitions under `resources.achievements`; the engine exposes cloned resource selectors and emits ordered effects for external consumers. The primitives are documented in `docs/Achievements.md`
  - Voice audio is stored under `resources.voices[sceneId][voiceId]` and line actions reference the scene-local `voiceId`
  - Layout text elements should reference shared styles with `textStyleId`
  - Inline-layout visual items should put RouteGraphics elements under `layout.elements`; this is the preferred way to author direct text or mixed inline visual content
  - Legacy text-backed visual items put text-specific data under `text` and reference shared styles with `text.textStyleId`
  - `resources.colors[*].hex` should be opaque hex only; text fill, stroke, and shadow transparency should be authored on `resources.textStyles` with `colorAlpha`, `strokeAlpha`, and `shadow.alpha`, not inside `resources.colors`
  - Layout sprite elements should reference images with `imageId` and optional `hoverImageId` / `clickImageId`
  - Layout rect elements should reference shared colors with `colorId` and optional `hover.colorId` / `click.colorId` / `rightClick.colorId`
  - Authored inline `textStyle` objects, authored sprite `src` / `hover.src` / `click.src` fields, and authored rect `fill` / `hover.fill` / `click.fill` / `rightClick.fill` fields in layout elements are invalid and fail fast at render-state construction
  - The one exception is a run inside the `content` array of a `text` or `text-revealing` element, such as an item of dialogue content. A run may carry a narrow inline `textStyle` that allows only `fontWeight`, `fontStyle`, `textDecoration`, and `fill`; any other field fails fast. When a run has both `textStyleId` and `textStyle`, `textStyleId` resolves first and the inline fields then replace the matching fields. See `Inline Text Run Styles` in [RouteEngine.md](./RouteEngine.md)
- **story**: Scenes, sections, and lines that define the narrative flow
  - Scene containers remain part of authored story structure
  - Section IDs are globally unique across scenes and are the primary runtime routing key

Project data is treated as immutable runtime input. It can be atomically
replaced through `updateProjectData`; an active L10n package is reapplied to the
new canonical project before the replacement is installed.

### System State

Mutable runtime state managed by the system store. Key components:

- **global**: Application-wide settings
  - `pendingEffects`: Queue of side effects to execute
  - `autoMode` / `skipMode`: Playback mode flags
  - `dialogueUIHidden`: UI visibility toggle
  - `accountViewedRegistry`: Account-level seen registry used by skip-unseen checks
  - `accountReplayRegistry`: Account-level set of unlocked replay scene IDs
  - `nextLineConfig`: Controls line advancement behavior
  - `saveSlots`: Save game data
  - `isLineCompleted`: Whether current line animation finished

- **contexts**: Stack of isolated game contexts (supports title screen, gameplay, replays)
  - `currentPointerMode`: Always `'read'`
  - `pointers`: Position tracker for the active read location
  - `configuration`: Context-specific settings
  - `views`: Context-owned compatibility view metadata. Active authored overlays live in `global.overlayStack`.
  - `bgm`: Legacy compatibility field; active background music is derived from
    the current section's presentation state
  - `variables`: Stored game variables. Computed variables are projected from state and resources when template data is built; they are not stored here.
  - `dialogueHistory`: Chronological, context-local dialogue occurrences and the active-branch cursor. It is created lazily when dialogue is displayed and saved with the context.
  - `rollback`: Active branch timeline for rollback navigation

### History and Seen State

The engine has separate concepts that should not be collapsed:

- `historyDialogue`: A render-time dialogue backlog projection of the active context's chronological dialogue log. It crosses section boundaries, follows the active branch, and is used by layouts without restoring story state.
- `context.rollback.timeline`: The active path for rollback navigation in the current context. It crosses sections and is saved with slots, but abandoned future checkpoints are removed when the player rolls back and branches.
- `global.accountViewedRegistry`: The account-level seen snapshot. It is persisted outside slots and is not replaced by `loadSlot`.
- `global.accountReplayRegistry`: The account-level replay unlock set. It is persisted outside slots and is not replaced by `loadSlot`.

`runtime.skipUnseenText` is a device-level preference. The seen data it checks is account-level: skip-unseen uses `global.accountViewedRegistry`, not save slots or `rollback.timeline`.

### Presentation State

Derived state computed from project data and system state. Represents **what should be displayed** without rendering specifics.

```js
const presentationState = constructPresentationState(presentations);
```

Presentation state includes:

- `background`: Current background or CG
  - `colorId` references `resources.colors` for the persistent solid backing color behind the background resource; if omitted, the backing color falls back to `screen.backgroundColor`, then black
- `dialogue`: Speaker, layered speaker sprite, text content, mode (ADV/NVL)
- `character`: Character sprites and positions
- `visual`: Additional visual elements, including image, video, spritesheet, particle, shared-layout, inline-layout, and legacy text-backed visuals
- `bgm` / `sfx` / `voice`: Audio configuration
- `animation`: Active animations
- `layout`: UI layouts
- `choice`: Choice menu data

### Render State

Final output format ready for the renderer:

```js
const renderState = constructRenderState({
  presentationState,
  resources,
});
```

Render state structure:

- `elements`: Tree of renderable elements (containers, sprites, text)
- `animations`: Renderer animation descriptors to apply
- `audio`: Sound effects and music to play

## Contexts

Contexts provide isolated environments for different game states:

- **Title Screen Context**: The main menu before starting a game
- **Gameplay Context**: Active game session (new game or loaded save)
- **Replay Context**: History replay mode with read-only global variables

All contexts share global state but maintain their own:

- Pointer positions
- Rollback timelines
- Variables
- View stacks

## Pointers

Pointers are the core navigation mechanism in route-engine. A pointer tracks the current position in the story by referencing a `sectionId` and `lineId`.
Section IDs are globally unique, so section lookup is scene-agnostic at runtime even though scenes still exist in authored project data.

### Pointer Structure

```js
pointer: {
  sectionId: 'chapter_1_intro',
  lineId: 'line_42'
}
```

Some runtime paths may also carry `sceneId` as additional metadata, but the
authoritative lookup key is the globally unique `sectionId`.

The pointer always points to a specific line within a specific section. The engine uses this to:

- Retrieve the current line's content and actions
- Determine which lines to include in presentation state (all lines from start of section up to current line)
- Navigate forward/backward through the story

### How Navigation Works

When `nextLine` is executed:

1. Get the current pointer's `sectionId` and `lineId`
2. Find the section using `selectSection({ sectionId })`
3. Find the current line's index in `section.lines`
4. Move to `lines[currentIndex + 1]`
5. Update the pointer with the new `lineId`

```js
// Simplified nextLine logic
const section = selectSection({ sectionId });
const currentIndex = section.lines.findIndex((line) => line.id === lineId);
const nextLine = section.lines[currentIndex + 1];
pointer.lineId = nextLine.id;
```

### Active Pointer

Each context maintains a single active read pointer:

```js
pointers: {
  read: { sectionId: '...', lineId: '...' }
}
```

- The read pointer advances through lines sequentially during gameplay.
- Back navigation is handled by the rollback timeline, not a separate history pointer.

## Line Navigation

### Manual Navigation

- Controlled by `nextLineConfig.manual`
- `enabled`: Whether manual advancement is allowed
- `requireLineCompleted`: Whether line must finish animating first

### Auto Navigation

- Controlled by `nextLineConfig.auto`
- `enabled`: Whether auto-advance is active
- `trigger`: When to advance (`'fromStart'` or `'fromComplete'`)
- `delay`: Milliseconds to wait before advancing
- `applyMode: "singleLine"` limits the config to the current line. It ends
  when the story leaves that line in any way, including `sectionTransition`
  and `jumpToLine`.

Global playback modes use a different timing model:

- Global `autoMode` starts its delay after the current line is completed.
- In practice, completion is driven by Route Graphics `renderComplete`, so text reveal and other tracked render work finish first.
- Its delay is the persisted `autoForwardDelay` minimum plus length-derived reading time adjusted by `autoForwardSpeed`. The speed setting ranges from `0` (half speed) through `50` (normal) to `100` (double speed). Reading time starts at 60ms per weighted grapheme in the current line's resolved dialogue text, counted with the bundled Unicode 17.0 grapheme rules and script data on every host. Han, Hiragana, Katakana, and Hangul graphemes have a weight of 3, whitespace has a weight of 0.5, and other graphemes have a weight of 1. The result is capped at 20 seconds unless the configured minimum is already higher.
- ADV append and NVL timing only measure visible dialogue introduced by the current line; prior accumulated dialogue, character names, and content discarded by `dialogue.clear` are not counted.
- Global `skipMode` does not wait for completion; it advances aggressively on its own short timer.
- `nextLineConfig.auto` is the only built-in auto-like behavior that can intentionally start from line start via `trigger: "fromStart"`.
- `nextLineConfig.auto.delay` remains a fixed authored delay and is not length-adjusted.
- Global `autoMode` and `skipMode` act for the reader, so they never advance a
  line whose `nextLineConfig.manual.enabled` is `false`. Global `autoMode` also
  leaves a line with an enabled `nextLineConfig.auto` to that authored delay.
  Both modes stay on and resume on the following line.
- The built-in effects handler reconciles all three timing sources onto one
  physical ticker callback. Co-due logical timers produce one progression,
  while unchanged descriptors preserve their exact remaining duration.
- Line occurrences and auto/skip sessions have private monotonic ownership
  identities. They are transactional with story state but are not public or
  persisted. Rollback-restored authored timing remains suppressed until its
  occurrence or configuration changes.
- Scheduler reconciliation occurs only after the outer action/effect cycle is
  settled. An unsettled or failed cycle clears timing fail-closed.

## Dialogue Modes

### ADV Mode (Adventure)

Traditional visual novel style with one text box showing the current line. Each new line replaces the previous content.

### NVL Mode (Novel)

Novel-style display where lines accumulate on screen. Text is appended rather than replaced.

## Actions and Effects

### Actions

Functions that mutate system state. Examples:

- `nextLine`: Advance to next line
- `rollbackByOffset`: Go back through rollback checkpoints
- `sectionTransition`: Jump to a different section
- `jumpToLine`: Jump to specific line
- `conditional`: Execute the first matching/default branch, then continue once unless the batch invokes section/reset routing or otherwise navigates
- `toggleAutoMode` / `toggleSkipMode`: Control playback
- `toggleDialogueUI`: Show/hide dialogue box

### Pending Effects

Side effects queued during action execution:

- `render`: Re-render the current state
- `handleLineActions`: Process actions attached to a line
- `startAutoNextTimer` / `clearAutoNextTimer`: Legacy auto timer compatibility
- `startSkipNextTimer` / `clearSkipNextTimer`: Legacy skip timer compatibility
- `nextLineConfigTimer` / `clearNextLineConfigTimer`: Legacy authored timer compatibility

The built-in `createEffectsHandler(...)` opts into the V1 playback schedule, so
the engine filters those six legacy timer effects and supplies one complete
authoritative schedule after state settles. A custom handler without the V1
capability continues to receive the legacy effects unchanged. Other
replaceable built-in effects such as `render`, line-action dispatch, and
full-snapshot persistence are coalesced; custom effect names are preserved and
must be handled explicitly.

## Store Architecture

The engine uses a custom store implementation (`createStore`) with:

- **Selectors**: Pure functions starting with `select*` that read state
- **Actions**: Functions that mutate state via Immer

```js
const store = createStore(initialState, {
  selectCount: (state) => state.count,
  increment: (state) => {
    state.count++;
  },
});
```

### Action Executors

Two patterns for processing multiple actions:

**Sequential Executor**: Applies all actions to each payload in sequence

```js
const executor = createSequentialActionsExecutor(createInitialState, actions);
const result = executor(payloads);
```

**Selective Executor**: Applies only specified actions with their payloads

```js
const executor = createSelectiveActionsExecutor(
  deps,
  actions,
  createInitialState,
);
const result = executor({ actionName: payload });
```

## Viewed Registry

Tracks content the player has seen:

- **sections**: Array of `{ sectionId, lastLineId }` entries
- **resources**: Array of `{ resourceId }` entries

For lines, this is intentionally a section-level frontier model:

- `lastLineId` means the furthest seen line reached within that section.
- Any line at or before that frontier is treated as seen.
- This assumes section flow is effectively linear, which matches the engine's current use of seen-lines for skip behavior and progress tracking.

The frontier is updated when the current line is completed and also when advancing away from the current line. That keeps the final completed line in a section marked as seen even if there is no later line to move to.

Resources are marked as viewed when the player enters a line whose presentation shows or plays them: the background, visual items, character sprites, dialogue speaker sprites, and BGM sounds. `addViewedResource` marks any other resource.

Used for:

- Skip mode (skip only viewed content)
- Unlocking gallery items
- Tracking completion progress

## Save System

Save slots store:

- `slotId`: Unique identifier
- `savedAt`: Unix timestamp
- `image`: Screenshot (base64)
- `state`: Serialized game state
