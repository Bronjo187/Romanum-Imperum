import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { SeededPRNG } from '../src/core/prng.js';
import { CommandDispatcher } from '../src/core/commandDispatcher.js';
import { TimeSystem } from '../src/time/timeSystem.js';
import { GameState } from '../src/state/gameState.js';
import { MapGrid } from '../src/map/mapGrid.js';
import { UnitsModule } from '../src/units/unitsModule.js';
import { FogOfWarModule } from '../src/fog/fogOfWar.js';
import { LAND_CLASSES, SHIP_CLASSES, applyLandClassStats } from '../src/units/unitTypes.js';
import { CAMPAIGN_CONFIG, CampaignModule } from '../src/gameplay/campaignModule.js';
import { ROME_GRAIN_ECONOMY_DEFAULTS } from '../src/gameplay/buildingsModule.js';
import {
  computeCuriaSeats,
  computeMilitaryGrainUpkeep,
  computeMilitaryUpkeep,
  syncSenateFromCuria,
} from '../src/gameplay/politicsModule.js';

function createBarracksTestEnv() {
  const eventBus = new EventBus();
  const timeSystem = new TimeSystem({ eventBus });
  const gameState = new GameState({ timeSystem, eventBus });
  const prng = new SeededPRNG(gameState.prngState);
  const mapGrid = new MapGrid();
  const unitsModule = new UnitsModule({ gameState, eventBus, mapGrid, autoSpawn: true });
  const fogOfWar = new FogOfWarModule({ gameState, mapGrid, unitsModule, eventBus });
  const campaignModule = new CampaignModule({
    gameState,
    mapGrid,
    unitsModule,
    eventBus,
    prng,
    spawnCaravan: false,
    spawnPirate: false,
    spawnBarbarian: false,
    spawnCarthage: false,
  });
  campaignModule.setFogOfWar(fogOfWar);

  const dispatcher = new CommandDispatcher({
    unitsModule,
    campaignModule,
    eventBus,
  });

  let baseTick = 0;
  function stepBaseTicks(n) {
    for (let i = 0; i < n; i++) {
      baseTick += 1;
      eventBus.emit('time:baseTick', { tick: baseTick });
      if (baseTick % 10 === 0) {
        const day = baseTick / 10;
        eventBus.emit('time:dayTick', {
          day,
          tick: baseTick,
          date: { formatted: `Tag ${day}` },
        });
      }
    }
  }

  return {
    eventBus,
    gameState,
    mapGrid,
    unitsModule,
    fogOfWar,
    campaignModule,
    dispatcher,
    stepBaseTicks,
    getTick: () => baseTick,
  };
}

test('Phase 3A-1 (1): LAND_CLASSES Stats, lineare Parität (4×centuria === 2×cohors === 1×legio) & applyLandClassStats', () => {
  const c = LAND_CLASSES.centuria;
  const co = LAND_CLASSES.cohors;
  const l = LAND_CLASSES.legio;

  assert.deepEqual(
    {
      label: c.label,
      cohortWeight: c.cohortWeight,
      speedTilesPerDay: c.speedTilesPerDay,
      visionRadius: c.visionRadius,
      maxHp: c.maxHp,
      attack: c.attack,
      buildCost: c.buildCost,
      buildTicks: c.buildTicks,
      upkeepPerDay: c.upkeepPerDay,
      upkeepGrainPerDay: c.upkeepGrainPerDay,
      requiresMandate: c.requiresMandate,
    },
    {
      label: 'Zenturie',
      cohortWeight: 1,
      speedTilesPerDay: 5.5,
      visionRadius: 8,
      maxHp: 45,
      attack: 6,
      buildCost: 35,
      buildTicks: 30,
      upkeepPerDay: 1,
      upkeepGrainPerDay: 1,
      requiresMandate: false,
    }
  );

  assert.deepEqual(
    {
      label: co.label,
      cohortWeight: co.cohortWeight,
      speedTilesPerDay: co.speedTilesPerDay,
      visionRadius: co.visionRadius,
      maxHp: co.maxHp,
      attack: co.attack,
      buildCost: co.buildCost,
      buildTicks: co.buildTicks,
      upkeepPerDay: co.upkeepPerDay,
      upkeepGrainPerDay: co.upkeepGrainPerDay,
      requiresMandate: co.requiresMandate,
    },
    {
      label: 'Kohorte',
      cohortWeight: 2,
      speedTilesPerDay: 4.6,
      visionRadius: 6,
      maxHp: 90,
      attack: 12,
      buildCost: 70,
      buildTicks: 70,
      upkeepPerDay: 2,
      upkeepGrainPerDay: 2,
      requiresMandate: false,
    }
  );

  assert.deepEqual(
    {
      label: l.label,
      cohortWeight: l.cohortWeight,
      speedTilesPerDay: l.speedTilesPerDay,
      visionRadius: l.visionRadius,
      maxHp: l.maxHp,
      attack: l.attack,
      buildCost: l.buildCost,
      buildTicks: l.buildTicks,
      upkeepPerDay: l.upkeepPerDay,
      upkeepGrainPerDay: l.upkeepGrainPerDay,
      requiresMandate: l.requiresMandate,
    },
    {
      label: 'Legion',
      cohortWeight: 4,
      speedTilesPerDay: 4.0,
      visionRadius: 6,
      maxHp: 180,
      attack: 24,
      buildCost: 140,
      buildTicks: 140,
      upkeepPerDay: 4,
      upkeepGrainPerDay: 4,
      requiresMandate: true,
    }
  );

  // Lineare Parität: 4×centuria === 2×cohors === 1×legio
  for (const prop of ['cohortWeight', 'maxHp', 'attack', 'buildCost', 'upkeepPerDay', 'upkeepGrainPerDay']) {
    assert.equal(c[prop] * 4, l[prop], `4×centuria.${prop} muss 1×legio.${prop} entsprechen`);
    assert.equal(co[prop] * 2, l[prop], `2×cohors.${prop} muss 1×legio.${prop} entsprechen`);
  }

  // Legio I Italica startet sauber mit landClass: 'legio'
  const { gameState, unitsModule } = createBarracksTestEnv();
  const legioI = unitsModule.getUnitById(1);
  assert.ok(legioI);
  assert.equal(legioI.landClass, 'legio');
  assert.equal(legioI.cohortWeight, 4);
  assert.equal(legioI.maxHp, 180);
  assert.equal(legioI.hp, 180);
  assert.equal(legioI.attack, 24);
  assert.equal(legioI.upkeepPerDay, 4);
  assert.equal(legioI.upkeepGrainPerDay, 4);
  assert.equal(legioI.heroId, null);

  // applyLandClassStats: HP-Clamp bei bestehender Einheit & fogDirty bei Sichtwechsel
  legioI.hp = 120;
  legioI.fogDirty = false;
  gameState.factions.rome.fogOfWar.fogDirty = false;
  applyLandClassStats(legioI, 'centuria', { isNew: false, gameState });
  assert.equal(legioI.landClass, 'centuria');
  assert.equal(legioI.maxHp, 45);
  assert.equal(legioI.hp, 45, 'HP muss auf neues maxHp geclampt werden');
  assert.equal(legioI.visionRadius, 8);
  assert.equal(legioI.fogDirty, true, 'Sichtwechsel (6 -> 8) muss unit.fogDirty setzen');
  assert.equal(gameState.factions.rome.fogOfWar.fogDirty, true, 'Sichtwechsel muss Fraktions-fogDirty setzen');
});

test('Phase 3A-1 (2): RECRUIT_LAND_UNIT — Gold-/Mandats-Checks, Klientel-Aushebung, sequenzielle Queue & Spawn', () => {
  const { gameState, mapGrid, unitsModule, dispatcher, stepBaseTicks } = createBarracksTestEnv();
  const rome = gameState.factions.rome;
  const politics = rome.politics;
  rome.research.levels.army = 3;

  // 1) Ablehnung bei zu wenig Gold
  politics.treasury = 20;
  const noGold = dispatcher.dispatch({
    type: 'RECRUIT_LAND_UNIT',
    faction: 'rome',
    cityId: 'rome',
    landClass: 'centuria',
  });
  assert.equal(noGold.ok, false);
  assert.equal(noGold.reason, 'Nicht genug Gold');
  assert.equal(rome.barracksQueue.length, 0);

  // 2) Ablehnung für volle Legion ohne Senatsmehrheit (republic, senate, loyalSeats < 16)
  politics.treasury = 500;
  politics.senateMode = 'republic';
  politics.factions.optimates = 30;
  politics.factions.populares = 30;
  politics.factions.militarists = 30;
  politics.seatBonus = 0;
  politics.adlectioSeats = 0;
  syncSenateFromCuria(rome);
  assert.ok(computeCuriaSeats(politics).loyalSeats < 16);

  const noMandate = dispatcher.dispatch({
    type: 'RECRUIT_LAND_UNIT',
    faction: 'rome',
    cityId: 'rome',
    landClass: 'legio',
    allegiance: 'senate',
  });
  assert.equal(noMandate.ok, false);
  assert.equal(noMandate.reason, 'Senatsmehrheit für volle Legion erforderlich');
  assert.equal(rome.barracksQueue.length, 0);

  // 3) Klientel-Aushebung ('personal') für volle Legion trotz fehlender Senatsmehrheit erlaubt (+40 Gold, -6 Optimaten)
  const optBefore = politics.factions.optimates;
  const goldBefore = politics.treasury;
  const personalLegio = dispatcher.dispatch({
    type: 'RECRUIT_LAND_UNIT',
    faction: 'rome',
    cityId: 'rome',
    landClass: 'legio',
    allegiance: 'personal',
  });
  assert.equal(personalLegio.ok, true);
  assert.equal(politics.treasury, goldBefore - (140 + 40));
  assert.equal(politics.factions.optimates, optBefore - 6);
  assert.equal(personalLegio.order.readyAtBaseTick, 140);

  // 4) Sequenzielle Einreihung in derselben Stadt ('rome'): Centuria (+30) -> readyAtBaseTick 170, Cohors (+70) -> 240
  const centRes = dispatcher.dispatch({
    type: 'RECRUIT_LAND_UNIT',
    faction: 'rome',
    cityId: 'rome',
    landClass: 'centuria',
    allegiance: 'senate',
  });
  assert.equal(centRes.ok, true);
  assert.equal(centRes.order.readyAtBaseTick, 170);

  const cohRes = dispatcher.dispatch({
    type: 'RECRUIT_LAND_UNIT',
    faction: 'rome',
    cityId: 'rome',
    landClass: 'cohors',
    allegiance: 'senate',
  });
  assert.equal(cohRes.ok, true);
  assert.equal(cohRes.order.readyAtBaseTick, 240);
  assert.equal(rome.barracksQueue.length, 3);

  // Vor Tick 140 noch nichts gespawnt
  stepBaseTicks(139);
  assert.equal(rome.barracksQueue.length, 3);

  // Bei Tick 140 spawnt Legio II (personal)
  stepBaseTicks(1);
  assert.equal(rome.barracksQueue.length, 2);
  const spawnedLegio = unitsModule.getAllUnits().find((u) => u.name === 'Legio II');
  assert.ok(spawnedLegio, 'Legio II muss bei Tick 140 spawnen');
  assert.equal(spawnedLegio.allegiance, 'personal');
  assert.equal(spawnedLegio.landClass, 'legio');
  assert.equal(spawnedLegio.state, 'idle');
  assert.equal(spawnedLegio.heroId, null);
  assert.deepEqual(spawnedLegio.prevPos, spawnedLegio.currPos);
  assert.equal(mapGrid.isPassable(spawnedLegio.currentTile.col, spawnedLegio.currentTile.row, 'land'), true);

  // Bei Tick 170 spawnt Centuria I, bei Tick 240 spawnt Cohors I
  stepBaseTicks(30);
  const spawnedCent = unitsModule.getAllUnits().find((u) => u.name === 'Centuria I');
  assert.ok(spawnedCent, 'Centuria I muss bei Tick 170 spawnen');
  assert.equal(spawnedCent.landClass, 'centuria');
  assert.deepEqual(spawnedCent.prevPos, spawnedCent.currPos);

  stepBaseTicks(70);
  const spawnedCoh = unitsModule.getAllUnits().find((u) => u.name === 'Cohors I');
  assert.ok(spawnedCoh, 'Cohors I muss bei Tick 240 spawnen');
  assert.equal(spawnedCoh.landClass, 'cohors');
  assert.deepEqual(spawnedCoh.prevPos, spawnedCoh.currPos);
  assert.equal(rome.barracksQueue.length, 0);
});

test('Phase 3A-1 (3): Tages-Unterhalt (Gold & Getreide) für Land-Klassen & SHIP_CLASSES Bauzeiten (50/90/140)', () => {
  // SHIP_CLASSES Pacing prüfen
  assert.equal(SHIP_CLASSES.liburna.buildTicks, 50);
  assert.equal(SHIP_CLASSES.trireme.buildTicks, 90);
  assert.equal(SHIP_CLASSES.quinquereme.buildTicks, 140);

  const { gameState, mapGrid, unitsModule, stepBaseTicks } = createBarracksTestEnv();
  const rome = gameState.factions.rome;
  const romePoi = mapGrid.getPoi('rome');
  assert.ok(romePoi);

  // Budget hoch genug setzen (kein Überschreitungs-Strafsold), Haltung optimates (kein Rabatt)
  rome.politics.militaryBudgetCap = 50;
  rome.politics.stance = 'optimates';
  rome.politics.treasury = 200;
  rome.grain = 120;

  // Starteinheiten: Legio I Italica (4 Gold, 4 Getreide) + Classis Tyrrhena Trireme (2 Gold, 0 Getreide)
  // Zusätzlich je eine Zenturie (1/1), Kohorte (2/2) und Legion (4/4) spawnen
  unitsModule.spawnUnit({
    name: 'Centuria Test',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col,
    row: romePoi.row,
  });
  unitsModule.spawnUnit({
    name: 'Cohors Test',
    faction: 'rome',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row,
  });
  unitsModule.spawnUnit({
    name: 'Legio Test',
    faction: 'rome',
    type: 'legion',
    landClass: 'legio',
    col: romePoi.col,
    row: romePoi.row,
  });

  // Erwarteter Gold-Unterhalt: 4 (Legio I) + 2 (Trireme) + 1 (Centuria) + 2 (Cohors) + 4 (Legio) = 13
  // Erwarteter Getreide-Unterhalt Einheiten: 4 + 0 + 1 + 2 + 4 = 11 (+ 2 Basisverbrauch = 13)
  assert.equal(computeMilitaryUpkeep(gameState, 'rome'), 13);
  assert.equal(computeMilitaryGrainUpkeep(gameState, 'rome'), 11);

  stepBaseTicks(10); // 1 Tag

  assert.equal(rome.politics.treasury, 200 - 13, 'Tages-Tick muss exakten Gold-Unterhalt abbuchen');
  assert.equal(
    rome.grain,
    120 + ROME_GRAIN_ECONOMY_DEFAULTS.BASE_PRODUCTION - CAMPAIGN_CONFIG.DAILY_GRAIN_CONSUMPTION - 11,
    'Tages-Tick muss Eigenproduktion abzüglich Basis-Getreideverbrauch + Truppen-Getreideunterhalt buchen'
  );
});
