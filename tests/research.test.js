import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { TimeSystem } from '../src/time/timeSystem.js';
import { GameState } from '../src/state/gameState.js';
import { MapGrid } from '../src/map/mapGrid.js';
import { UnitsModule } from '../src/units/unitsModule.js';
import { CampaignModule, getEffectiveAttack } from '../src/gameplay/campaignModule.js';
import { ResearchModule, RESEARCH_CATALOG, ensureResearchState, getResearchBonuses } from '../src/gameplay/researchModule.js';
import {
  BUILDINGS_CATALOG,
  getBuildingLevelTotal,
  getCityRecruitTicks,
  getRomeBuildingGoldIncome,
  getRomeGrainEconomy,
  getRomeMaxGrain,
} from '../src/gameplay/buildingsModule.js';
import { computeMilitaryGrainUpkeep, computePeopleDailyDrift } from '../src/gameplay/politicsModule.js';
import { CommandDispatcher } from '../src/core/commandDispatcher.js';
import { SeededPRNG } from '../src/core/prng.js';

function createHarness() {
  const eventBus = new EventBus();
  const timeSystem = new TimeSystem({ eventBus });
  const gameState = new GameState({ timeSystem, eventBus });
  const mapGrid = new MapGrid();
  const unitsModule = new UnitsModule({ gameState, eventBus, mapGrid });
  const prng = new SeededPRNG(gameState.prngState, gameState);
  const campaignModule = new CampaignModule({ gameState, mapGrid, unitsModule, eventBus, prng });
  const researchModule = new ResearchModule({ gameState, eventBus });
  const dispatcher = new CommandDispatcher({
    unitsModule,
    campaignModule,
    researchModule,
    eventBus,
  });
  return { eventBus, timeSystem, gameState, mapGrid, unitsModule, campaignModule, researchModule, dispatcher };
}

describe('Forschungssystem Schritt 1 (2D-Logik)', () => {
  it('Alt-State-Kompatibilität, Start-Einheiten intakt & max. 1 laufende Forschung per Integer-Ticks', () => {
    const { eventBus, gameState, unitsModule, dispatcher } = createHarness();

    // Alt-State ohne research simulieren
    delete gameState.factions.rome.research;
    const ensured = ensureResearchState(gameState.factions.rome);
    assert.deepEqual(ensured.levels, { economy: 1, army: 1, navy: 1 });
    assert.equal(ensured.active, null);

    // Start-Einheiten bleiben intakt
    const romanUnits = unitsModule.getAllUnits().filter((u) => u.faction === 'rome' && u.alive);
    assert.ok(romanUnits.length >= 2);

    // Wirtschaft Stufe 2 starten (60 Gold, 5 Tage = 50 Ticks)
    gameState.factions.rome.politics.treasury = 500;
    const startRes = dispatcher.dispatch({ type: 'START_RESEARCH', faction: 'rome', branch: 'economy' });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.research.targetLevel, 2);
    assert.equal(startRes.research.readyAtBaseTick, 50);
    assert.equal(gameState.factions.rome.politics.treasury, 440);

    // Zweite parallele Forschung muss scheitern
    const secondRes = dispatcher.dispatch({ type: 'START_RESEARCH', faction: 'rome', branch: 'army' });
    assert.equal(secondRes.ok, false);
    assert.match(secondRes.reason, /läuft bereits/i);

    // 1 Tick vor Abschluss noch Stufe 1
    eventBus.emit('time:baseTick', { tick: 49 });
    assert.equal(gameState.factions.rome.research.levels.economy, 1);
    assert.ok(gameState.factions.rome.research.active !== null);

    // Exakt bei Tick 50 abgeschlossen
    eventBus.emit('time:baseTick', { tick: 50 });
    assert.equal(gameState.factions.rome.research.levels.economy, 2);
    assert.equal(gameState.factions.rome.research.active, null);

    // Katalog-Eckdaten prüfen
    assert.deepEqual(
      RESEARCH_CATALOG.economy.levels.map((l) => [l.costGold, l.durationDays]),
      [[0, 0], [60, 5], [280, 10], [900, 15]]
    );
    assert.deepEqual(
      RESEARCH_CATALOG.army.levels.map((l) => [l.costGold, l.durationDays]),
      [[0, 0], [70, 6], [320, 11], [950, 16]]
    );
    assert.deepEqual(
      RESEARCH_CATALOG.navy.levels.map((l) => [l.costGold, l.durationDays]),
      [[0, 0], [75, 6], [360, 11], [1000, 16]]
    );
  });

  it('Sperren in commandDispatcher.js für Gebäude ab Stufe 2, Einheiten/Schiffe und 4/4-Merges', () => {
    const { gameState, mapGrid, unitsModule, dispatcher } = createHarness();
    gameState.factions.rome.politics.treasury = 2000;

    // Gebäude: Stufe 1 erlaubt, Stufe 2 ohne Wirtschaft 2 gesperrt
    const b1 = dispatcher.dispatch({ type: 'CONSTRUCT_BUILDING', faction: 'rome', cityId: 'rome', buildingId: 'villa_rustica' });
    assert.equal(b1.ok, true);
    const b2Locked = dispatcher.dispatch({ type: 'CONSTRUCT_BUILDING', faction: 'rome', cityId: 'rome', buildingId: 'villa_rustica' });
    assert.equal(b2Locked.ok, false);
    assert.match(b2Locked.reason, /Wirtschaft Stufe 2/i);

    gameState.factions.rome.research.levels.economy = 2;
    const b2Ok = dispatcher.dispatch({ type: 'CONSTRUCT_BUILDING', faction: 'rome', cityId: 'rome', buildingId: 'villa_rustica' });
    assert.equal(b2Ok.ok, true);

    // Landeinheiten: centuria erlaubt, cohors (Heer 2) & legio (Heer 3) gesperrt
    assert.equal(
      dispatcher.dispatch({ type: 'RECRUIT_LAND_UNIT', faction: 'rome', cityId: 'rome', landClass: 'centuria' }).ok,
      true
    );
    const cohorsLocked = dispatcher.dispatch({ type: 'RECRUIT_LAND_UNIT', faction: 'rome', cityId: 'rome', landClass: 'cohors' });
    assert.equal(cohorsLocked.ok, false);
    assert.match(cohorsLocked.reason, /Heer Stufe 2/i);

    const legioLocked = dispatcher.dispatch({ type: 'RECRUIT_LAND_UNIT', faction: 'rome', cityId: 'rome', landClass: 'legio' });
    assert.equal(legioLocked.ok, false);
    assert.match(legioLocked.reason, /Heer Stufe 3/i);

    // Schiffe: liburna erlaubt, trireme (Flotte 2) & quinquereme (Flotte 3) gesperrt
    assert.equal(
      dispatcher.dispatch({ type: 'BUILD_SHIP', faction: 'rome', shipClass: 'liburna' }).ok,
      true
    );
    const triLocked = dispatcher.dispatch({ type: 'BUILD_SHIP', faction: 'rome', shipClass: 'trireme' });
    assert.equal(triLocked.ok, false);
    assert.match(triLocked.reason, /Flotte Stufe 2/i);

    const quinqLocked = dispatcher.dispatch({ type: 'BUILD_SHIP', faction: 'rome', shipClass: 'quinquereme' });
    assert.equal(quinqLocked.ok, false);
    assert.match(quinqLocked.reason, /Flotte Stufe 3/i);

    // 4/4-Merge vor Heer 3 gesperrt, ab Heer 3 erlaubt
    const romeCity = mapGrid.getCity('rome');
    const c1 = unitsModule.spawnUnit({
      name: 'Cohors I',
      faction: 'rome',
      type: 'legion',
      landClass: 'cohors',
      cohortWeight: 2,
      col: romeCity.col,
      row: romeCity.row,
    });
    const c2 = unitsModule.spawnUnit({
      name: 'Cohors II',
      faction: 'rome',
      type: 'legion',
      landClass: 'cohors',
      cohortWeight: 2,
      col: romeCity.col,
      row: romeCity.row,
    });

    const mergeLocked = dispatcher.dispatch({
      type: 'MERGE_UNITS',
      faction: 'rome',
      targetUnitId: c1.id,
      sourceUnitIds: [c2.id],
    });
    assert.equal(mergeLocked.ok, false);
    assert.match(mergeLocked.reason, /Heer Stufe 3/i);

    gameState.factions.rome.research.levels.army = 3;
    const mergeOk = dispatcher.dispatch({
      type: 'MERGE_UNITS',
      faction: 'rome',
      targetUnitId: c1.id,
      sourceUnitIds: [c2.id],
      allegiance: 'personal',
    });
    assert.equal(mergeOk.ok, true);
  });

  it('Progressive Gebäude-Skalierung (Stufe 1–4) & alle Forschungs-Effekte', () => {
    const { gameState, mapGrid, unitsModule, campaignModule } = createHarness();
    const romeCity = mapGrid.getCity('rome');

    // Progressive Gesamtwerte 1..4 prüfen
    assert.deepEqual([1, 2, 3, 4].map((l) => getBuildingLevelTotal('villa_rustica', l)), [3, 8, 17, 33]);
    assert.deepEqual([1, 2, 3, 4].map((l) => getBuildingLevelTotal('macellum', l)), [3, 9, 21, 45]);
    assert.deepEqual([1, 2, 3, 4].map((l) => getBuildingLevelTotal('horreum', l)), [80, 220, 460, 860]);
    assert.deepEqual([1, 2, 3, 4].map((l) => getBuildingLevelTotal('castra', l)), [0.12, 0.24, 0.38, 0.55]);
    assert.ok(BUILDINGS_CATALOG.villa_rustica.costs[3] > BUILDINGS_CATALOG.villa_rustica.costs[0] * 10);

    romeCity.buildings = { villa_rustica: 4, macellum: 4, horreum: 4, castra: 4 };
    assert.equal(getRomeGrainEconomy(gameState, mapGrid).buildingProduction, 33);
    assert.equal(getRomeBuildingGoldIncome(gameState, mapGrid), 45);
    assert.equal(getRomeMaxGrain(gameState, mapGrid), 200 + 860);
    assert.equal(getCityRecruitTicks(gameState, 'rome', 100, mapGrid), 45);

    // Wirtschaft 3 & 4: +25% besetzte Steuern, +100 maxGrain, positiver Volks-Drift
    const driftBefore = computePeopleDailyDrift(gameState, 'rome').totalDrift;
    gameState.factions.rome.research.levels.economy = 4;
    assert.equal(getResearchBonuses(gameState, 'rome').occupiedTaxMult, 1.25);
    assert.equal(getRomeMaxGrain(gameState, mapGrid), 200 + 860 + 100);
    const driftAfter = computePeopleDailyDrift(gameState, 'rome');
    assert.ok(driftAfter.breakdown.research > 0);
    assert.ok(driftAfter.totalDrift > driftBefore);

    // Heer 2/3/4: Marschtempo, Kampfwerte (+15% / +30%) & -25% Getreide-Unterhalt
    const legion = unitsModule.getAllUnits().find((u) => u.faction === 'rome' && u.domain === 'land');
    const baseAtk = getEffectiveAttack(legion, gameState.factions.rome);
    const baseGrainUpkeep = computeMilitaryGrainUpkeep(gameState, 'rome');

    gameState.factions.rome.research.levels.army = 3;
    assert.ok(Math.abs(getEffectiveAttack(legion, gameState.factions.rome) - baseAtk * 1.15) < 1e-6);

    gameState.factions.rome.research.levels.army = 4;
    assert.ok(Math.abs(getEffectiveAttack(legion, gameState.factions.rome) - baseAtk * 1.3) < 1e-6);
    assert.equal(computeMilitaryGrainUpkeep(gameState, 'rome'), Math.round(baseGrainUpkeep * 0.75 * 100) / 100);

    // Flotte 2/3/4: Patrouillenfläche (+20% / +35%), schwere Schiffe Trireme & Quinquereme (+25%), Bauzeit (-25%) & Kosten (-20%)
    const fleet = unitsModule.getAllUnits().find((u) => u.faction === 'rome' && u.domain === 'sea');
    const baseBudget = unitsModule.setFleetConfig(fleet.id, { shipClass: 'quinquereme', shipCount: 1 }).tileBudget;
    const baseQuinqAtk = getEffectiveAttack(fleet, gameState.factions.rome);

    gameState.factions.rome.research.levels.navy = 2;
    const l2Budget = unitsModule.setFleetConfig(fleet.id, { shipClass: 'quinquereme', shipCount: 1 }).tileBudget;
    assert.equal(l2Budget, Math.round(baseBudget * 1.2));

    gameState.factions.rome.research.levels.navy = 3;
    assert.ok(Math.abs(getEffectiveAttack(fleet, gameState.factions.rome) - baseQuinqAtk * 1.25) < 1e-6);
    unitsModule.setFleetConfig(fleet.id, { shipClass: 'trireme', shipCount: 1 });
    assert.ok(Math.abs(getEffectiveAttack(fleet, gameState.factions.rome) - 16 * 1.25) < 1e-6);
    unitsModule.setFleetConfig(fleet.id, { shipClass: 'liburna', shipCount: 1 });
    assert.equal(getEffectiveAttack(fleet, gameState.factions.rome), 12);
    unitsModule.setFleetConfig(fleet.id, { shipClass: 'quinquereme', shipCount: 1 });

    gameState.factions.rome.research.levels.navy = 4;
    const l4Budget = unitsModule.setFleetConfig(fleet.id, { shipClass: 'quinquereme', shipCount: 1 }).tileBudget;
    assert.equal(l4Budget, Math.round(baseBudget * 1.35));

    gameState.factions.rome.politics.treasury = 500;
    const shipOrder = campaignModule.enqueueShipBuild({ faction: 'rome', shipClass: 'quinquereme' });
    assert.equal(shipOrder.ok, true);
    assert.equal(shipOrder.order.buildCost, Math.round(130 * 0.8));
    assert.equal(shipOrder.order.buildTicks, Math.round(140 * 0.75));
  });
});
