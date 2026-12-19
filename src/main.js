// @ts-check

import { EventBus } from './core/eventBus.js';
import { Engine } from './core/engine.js';
import { SeededPRNG } from './core/prng.js';
import { CommandDispatcher } from './core/commandDispatcher.js';
import { TimeSystem } from './time/timeSystem.js';
import { GameState } from './state/gameState.js';
import { MapModule } from './map/mapModule.js';
import { UnitsModule } from './units/unitsModule.js';
import { CampaignModule } from './gameplay/campaignModule.js';
import { PoliticsModule } from './gameplay/politicsModule.js';
import { RecruitmentModule } from './gameplay/recruitmentModule.js';
import { ResearchModule } from './gameplay/researchModule.js';
import { FogOfWarModule } from './fog/fogOfWar.js';
import { FogRenderer } from './fog/fogRenderer.js';
import { UnitRenderer } from './units/unitRenderer.js';
import { PatrolRenderer } from './units/patrolRenderer.js';
import { UnitInput } from './units/unitInput.js';
import { HotkeyController } from './ui/hotkeyController.js';
import { UIManager } from './ui/uiManager.js';

/**
 * Bootstrap für Schritt 1:
 * Verdrahtet die getrennten Module (Core, Time, State, Map, Units, UI)
 * mit strikter Trennung von realDeltaTime und gameDeltaTime.
 */
function bootstrap() {
  const eventBus = new EventBus();
  const timeSystem = new TimeSystem({ eventBus });
  const engine = new Engine({ timeSystem, eventBus });
  const gameState = new GameState({ timeSystem, eventBus });

  const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('viewport-canvas'));

  const mapModule = new MapModule({
    canvas,
    gameState,
    eventBus,
  });

  const unitsModule = new UnitsModule({
    gameState,
    eventBus,
    mapGrid: mapModule.grid,
  });

  // Deterministischer Mulberry32-PRNG (Zustand in gameState.prngState)
  const prng = new SeededPRNG(gameState.prngState, gameState);

  // Spielkreislauf (Karawane, Piraten, Barbaren, Abfang & Kampf) NACH UnitsModule, VOR FogOfWar
  const campaignModule = new CampaignModule({
    gameState,
    mapGrid: mapModule.grid,
    unitsModule,
    eventBus,
    prng,
  });

  // Wichtig: FogOfWarModule NACH UnitsModule & CampaignModule instanziieren
  const fogOfWar = new FogOfWarModule({
    gameState,
    mapGrid: mapModule.grid,
    unitsModule,
    eventBus,
  });
  campaignModule.setFogOfWar(fogOfWar);

  // 3D-Kriegsnebel-Renderer (Antike-Pergament-Shader & 1:1 DataTexture)
  const fogRenderer = new FogRenderer({
    mapGrid: mapModule.grid,
    gameState,
    eventBus,
    viewerFactionId: 'rome',
  });
  mapModule.attachFogRenderer(fogRenderer);

  // Politisches Dilemma-System (Senat vs. Volk im politischen Tick alle 7 Tage)
  const politicsModule = new PoliticsModule({
    gameState,
    timeSystem,
    eventBus,
    prng,
  });

  // Aushebung & Werft (Fähren-Pool, 3 Kriegsschiff-Klassen & römische Legionen)
  const recruitmentModule = new RecruitmentModule({
    gameState,
    mapGrid: mapModule.grid,
    unitsModule,
    eventBus,
  });

  // Forschungssystem (3 Zweige × 4 Stufen, deterministische Integer-Ticks)
  const researchModule = new ResearchModule({
    gameState,
    eventBus,
  });

  const commandDispatcher = new CommandDispatcher({
    unitsModule,
    politicsModule,
    recruitmentModule,
    campaignModule,
    researchModule,
    eventBus,
  });

  const unitRenderer = new UnitRenderer({
    scene: mapModule.renderer3D.scene,
    camera: mapModule.renderer3D.camera,
    canvas,
    mapGrid: mapModule.grid,
    unitsModule,
    timeSystem,
    eventBus,
    fogOfWar,
    fogRenderer,
  });

  const patrolRenderer = new PatrolRenderer({
    scene: mapModule.renderer3D.scene,
    mapGrid: mapModule.grid,
    unitsModule,
    eventBus,
  });

  const unitInput = new UnitInput({
    canvas,
    commandDispatcher,
    unitsModule,
    unitRenderer,
    patrolRenderer,
    mapModule,
    fogOfWar,
    fogRenderer,
    gameState,
    eventBus,
  });
  unitInput.attach();

  const uiManager = new UIManager({
    timeSystem,
    gameState,
    eventBus,
    engine,
    mapModule,
    unitsModule,
    unitRenderer,
    campaignModule,
    politicsModule,
    recruitmentModule,
    commandDispatcher,
    fogOfWar,
    fogRenderer,
    unitInput,
    onResetCamera: () => mapModule.resetCamera(),
    onFocusPreset: (preset) => mapModule.focusPreset(preset),
    onToggleLogicOverlay: (visible) => mapModule.setLogicOverlayVisible(visible),
  });

  const hotkeys = new HotkeyController({
    timeSystem,
    onToggleDevFog: () => fogRenderer.toggleDevFogDisabled(),
  });
  hotkeys.attach();

  // 1) Simulations-Updates: erhalten strikt NUR gameDeltaTime (laufen nie in Pause)
  engine.registerSimulationUpdater((gameDeltaTime) => {
    unitsModule.updateSimulation(gameDeltaTime);
    mapModule.updateSimulation(gameDeltaTime);
  });

  // 2) Echtzeit-Updates: erhalten IMMER realDeltaTime (Kamera, Fog-Sync, POIs, 3D-Einheiten, Patrouillen & UI)
  engine.registerRealTimeUpdater((realDeltaTime) => {
    const gameDeltaTime = timeSystem.getSnapshot().lastFrame.gameDeltaTime;
    const waterOffset = mapModule.getWaterOffset();
    mapModule.updateCamera(realDeltaTime);
    fogRenderer.update();
    mapModule.updatePoiLandmarks(fogOfWar, fogRenderer.isDevFogDisabled);
    patrolRenderer.update(realDeltaTime, gameDeltaTime, waterOffset);
    unitRenderer.update(realDeltaTime, waterOffset);
    uiManager.update(realDeltaTime);
  });

  // 3) Render-Pass
  engine.registerRenderer((realDeltaTime) => {
    mapModule.render(realDeltaTime);
  });

  // Initialer System-Eintrag
  gameState.pushLog('system', 'Engine gestartet', 'Pausiert — Leertaste zum Fortsetzen');

  // Debug-Handle für die Browser-Konsole (nützlich beim Vibecoding)
  // @ts-ignore
  window.__GAME__ = {
    engine,
    timeSystem,
    gameState,
    prng,
    mapModule,
    unitsModule,
    campaignModule,
    politicsModule,
    recruitmentModule,
    researchModule,
    fogOfWar,
    fogRenderer,
    commandDispatcher,
    unitRenderer,
    patrolRenderer,
    unitInput,
    uiManager,
    eventBus,
  };

  engine.start();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
