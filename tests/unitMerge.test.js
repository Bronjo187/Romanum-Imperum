import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { SeededPRNG } from '../src/core/prng.js';
import { CommandDispatcher } from '../src/core/commandDispatcher.js';
import { GameState } from '../src/state/gameState.js';
import { MapGrid } from '../src/map/mapGrid.js';
import { UnitsModule } from '../src/units/unitsModule.js';
import {
  CampaignModule,
  getEffectiveAttack,
  getMergePreview,
} from '../src/gameplay/campaignModule.js';
import {
  computeCuriaSeats,
  computeMilitaryGrainUpkeep,
  computeMilitaryUpkeep,
  ensureCuriaPolitics,
  syncSenateFromCuria,
} from '../src/gameplay/politicsModule.js';

function createMergeEnv({ loyalSeatsMajority = true } = {}) {
  const eventBus = new EventBus();
  const gameState = new GameState({ eventBus, seed: 20260301 });
  const prng = new SeededPRNG(gameState.prngState);
  const mapGrid = new MapGrid();
  const unitsModule = new UnitsModule({
    gameState,
    eventBus,
    mapGrid,
    autoSpawn: false,
  });
  const campaignModule = new CampaignModule({
    gameState,
    mapGrid,
    unitsModule,
    eventBus,
    prng,
    spawnActors: false,
    spawnCarthage: false,
  });
  const dispatcher = new CommandDispatcher({
    unitsModule,
    campaignModule,
    eventBus,
  });

  const rome = gameState.factions.rome;
  rome.research.levels.army = 3;
  const politics = ensureCuriaPolitics(rome);
  politics.treasury = 300;
  politics.senateMode = 'republic';
  if (loyalSeatsMajority) {
    politics.factions.optimates = 75;
    politics.factions.populares = 75;
    politics.factions.militarists = 75;
  } else {
    politics.factions.optimates = 25;
    politics.factions.populares = 25;
    politics.factions.militarists = 25;
  }
  syncSenateFromCuria(rome);

  const romePoi = mapGrid.getPoi('rome');
  let tickCount = 0;
  const advanceTicks = (n) => {
    for (let i = 0; i < n; i++) {
      tickCount += 1;
      eventBus.emit('time:baseTick', { tick: tickCount });
    }
  };

  return {
    eventBus,
    gameState,
    mapGrid,
    unitsModule,
    campaignModule,
    dispatcher,
    rome,
    politics,
    romePoi,
    advanceTicks,
  };
}

test('1) Kein Masse-/Heilungs-Exploit: 2x Centuria -> Cohors & 2x Cohors -> Legio', () => {
  const { gameState, unitsModule, dispatcher, romePoi } = createMergeEnv({
    loyalSeatsMajority: true,
  });

  const c1 = unitsModule.spawnUnit({
    name: 'Centuria I',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col,
    row: romePoi.row,
  });
  const c2 = unitsModule.spawnUnit({
    name: 'Centuria II',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col + 1,
    row: romePoi.row,
  });
  c1.hp = 20;
  c2.hp = 25;

  const goldBefore = computeMilitaryUpkeep(gameState, 'rome');
  const grainBefore = computeMilitaryGrainUpkeep(gameState, 'rome');
  assert.equal(goldBefore, 2);
  assert.equal(grainBefore, 2);

  const preview = getMergePreview(gameState, c1.id, [c2.id]);
  assert.equal(preview.valid, true);
  assert.equal(preview.totalWeight, 2);
  assert.equal(preview.resultingClass, 'cohors');
  assert.equal(preview.combinedHp, 45);
  assert.equal(preview.newMaxHp, 90);
  assert.equal(preview.newAttack, 12);
  assert.equal(preview.newUpkeepGold, 2);
  assert.equal(preview.newUpkeepGrain, 2);
  assert.equal(preview.formationDays, 2);

  const res = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: c1.id,
    sourceUnitIds: [c2.id],
  });
  assert.equal(res.ok, true);
  assert.equal(c1.landClass, 'cohors');
  assert.equal(c1.cohortWeight, 2);
  assert.equal(c1.hp, 45);
  assert.equal(c1.maxHp, 90);
  assert.equal(c1.attack, 12);
  assert.equal(c1.upkeepPerDay, 2);
  assert.equal(c1.upkeepGrainPerDay, 2);
  assert.equal(c1.speedTilesPerDay, 4.6);
  assert.equal(c1.visionRadius, 6);
  assert.match(c1.name, /^Cohors /);
  assert.equal(unitsModule.getUnitById(c2.id), null);
  assert.equal(computeMilitaryUpkeep(gameState, 'rome'), goldBefore);
  assert.equal(computeMilitaryGrainUpkeep(gameState, 'rome'), grainBefore);

  // 2x Cohors -> Legio (4/4)
  const k1 = unitsModule.spawnUnit({
    name: 'Cohors X',
    faction: 'rome',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row,
  });
  const k2 = unitsModule.spawnUnit({
    name: 'Cohors XI',
    faction: 'rome',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row + 1,
  });

  const resLegio = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: k1.id,
    sourceUnitIds: [k2.id],
  });
  assert.equal(resLegio.ok, true);
  assert.equal(k1.landClass, 'legio');
  assert.equal(k1.cohortWeight, 4);
  assert.equal(k1.hp, 180);
  assert.equal(k1.maxHp, 180);
  assert.equal(k1.attack, 24);
  assert.equal(k1.upkeepPerDay, 4);
  assert.equal(k1.upkeepGrainPerDay, 4);
  assert.equal(k1.speedTilesPerDay, 4.0);
  assert.equal(k1.visionRadius, 6);
  assert.match(k1.name, /^Legio /);
});

test('2) Zwischenstufe (3/4), Folgemerge zu Legio (4/4) sowie Gewicht- & Distanzlimit', () => {
  const { unitsModule, dispatcher, romePoi, advanceTicks } = createMergeEnv({
    loyalSeatsMajority: true,
  });

  const cohors = unitsModule.spawnUnit({
    name: 'Cohors I',
    faction: 'rome',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row,
  });
  const cent1 = unitsModule.spawnUnit({
    name: 'Centuria I',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col + 1,
    row: romePoi.row,
  });
  const cent2 = unitsModule.spawnUnit({
    name: 'Centuria II',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col,
    row: romePoi.row + 1,
  });
  const farCent = unitsModule.spawnUnit({
    name: 'Centuria Fern',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col + 3,
    row: romePoi.row,
  });

  // Distanz > 2.5 ablehnen
  const tooFar = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: cohors.id,
    sourceUnitIds: [farCent.id],
  });
  assert.equal(tooFar.ok, false);
  assert.equal(tooFar.reason, 'Truppen zu weit voneinander entfernt');

  // Cohors (2) + Centuria (1) -> verstärkte Kohorte (weight 3)
  const step3 = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: cohors.id,
    sourceUnitIds: [cent1.id],
  });
  assert.equal(step3.ok, true);
  assert.equal(cohors.landClass, 'cohors');
  assert.equal(cohors.cohortWeight, 3);
  assert.equal(cohors.maxHp, 135);
  assert.equal(cohors.attack, 18);
  assert.equal(cohors.upkeepPerDay, 3);
  assert.equal(cohors.upkeepGrainPerDay, 3);
  assert.equal(cohors.speedTilesPerDay, 4.3);
  assert.equal(cohors.visionRadius, 6);

  // Formierung abschließen (20 Ticks)
  advanceTicks(20);
  assert.equal(cohors.state, 'idle');

  // Überschreitung > 4 (3 + 2 = 5) ablehnen
  const extraCohors = unitsModule.spawnUnit({
    name: 'Cohors II',
    faction: 'rome',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row,
  });
  const overflow = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: cohors.id,
    sourceUnitIds: [extraCohors.id],
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, 'Maximale Legionsgröße (4/4) überschritten');

  // 3/4 + Centuria (1) -> Legio (4/4)
  const step4 = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: cohors.id,
    sourceUnitIds: [cent2.id],
  });
  assert.equal(step4.ok, true);
  assert.equal(cohors.landClass, 'legio');
  assert.equal(cohors.cohortWeight, 4);
  assert.equal(cohors.maxHp, 180);
  assert.equal(cohors.attack, 24);
  assert.match(cohors.name, /^Legio /);
});

test('3) Senatsmandat & Klientel bei voller Legion sowie Vererbung ohne Zusatzkosten', () => {
  const { gameState, unitsModule, dispatcher, politics, romePoi } = createMergeEnv({
    loyalSeatsMajority: false,
  });
  assert.ok(computeCuriaSeats(politics).loyalSeats < 16);

  const k1 = unitsModule.spawnUnit({
    name: 'Cohors I',
    faction: 'rome',
    allegiance: 'senate',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row,
  });
  const k2 = unitsModule.spawnUnit({
    name: 'Cohors II',
    faction: 'rome',
    allegiance: 'senate',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col + 1,
    row: romePoi.row,
  });

  const preview = getMergePreview(gameState, k1.id, [k2.id]);
  assert.equal(preview.valid, true);
  assert.equal(preview.requiresPersonalClient, true);
  assert.equal(preview.clientCost, 40);

  // Als Senatslegion ohne Mehrheit ablehnen
  const rejected = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: k1.id,
    sourceUnitIds: [k2.id],
    allegiance: 'senate',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'Senatsmehrheit für volle Legion erforderlich');

  // Als Klientel-Legion gegen 40 Gold & -6 Optimaten erlauben
  const treasuryBefore = politics.treasury;
  const optimatesBefore = politics.factions.optimates;
  const accepted = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: k1.id,
    sourceUnitIds: [k2.id],
    allegiance: 'personal',
  });
  assert.equal(accepted.ok, true);
  assert.equal(k1.allegiance, 'personal');
  assert.equal(politics.treasury, treasuryBefore - 40);
  assert.equal(politics.factions.optimates, optimatesBefore - 6);

  // Bestehende personal-Einheit vererbt 'personal' ohne erneute Kosten
  const p1 = unitsModule.spawnUnit({
    name: 'Cohors III',
    faction: 'rome',
    allegiance: 'personal',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row,
  });
  const p2 = unitsModule.spawnUnit({
    name: 'Cohors IV',
    faction: 'rome',
    allegiance: 'senate',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row + 1,
  });

  const previewInherited = getMergePreview(gameState, p1.id, [p2.id]);
  assert.equal(previewInherited.requiresPersonalClient, false);
  assert.equal(previewInherited.clientCost, 0);

  const treasuryBeforeInherit = politics.treasury;
  const optimatesBeforeInherit = politics.factions.optimates;
  const inherited = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: p1.id,
    sourceUnitIds: [p2.id],
  });
  assert.equal(inherited.ok, true);
  assert.equal(p1.allegiance, 'personal');
  assert.equal(politics.treasury, treasuryBeforeInherit);
  assert.equal(politics.factions.optimates, optimatesBeforeInherit);
});

test('4) Formierungszeit (Integer-Ticks 20 / 30), Befehls-Sperre, -15% Defensivmalus & Abschluss-Toast', () => {
  const { eventBus, unitsModule, dispatcher, romePoi, advanceTicks } = createMergeEnv({
    loyalSeatsMajority: true,
  });

  /** @type {Array<any>} */
  const completedEvents = [];
  eventBus.on('units:formationCompleted', (ev) => completedEvents.push(ev));

  const c1 = unitsModule.spawnUnit({
    name: 'Centuria I',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col,
    row: romePoi.row,
  });
  const c2 = unitsModule.spawnUnit({
    name: 'Centuria II',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    col: romePoi.col + 1,
    row: romePoi.row,
  });

  const mergeCohors = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: c1.id,
    sourceUnitIds: [c2.id],
  });
  assert.equal(mergeCohors.ok, true);
  assert.equal(c1.state, 'forming');
  assert.equal(c1.formingUntilBaseTick, 20);
  // -15 % Defensivmalus während Formierung
  assert.equal(getEffectiveAttack(c1, null), 12 * 0.85);

  // Während Formierung: MOVE_UNIT abgelehnt
  const blockedMove = dispatcher.dispatch({
    type: 'MOVE_UNIT',
    faction: 'rome',
    unitId: c1.id,
    targetCol: romePoi.col + 2,
    targetRow: romePoi.row,
  });
  assert.equal(blockedMove.ok, false);
  assert.equal(blockedMove.reason, 'Einheit formiert sich noch');

  // Nach 19 Ticks immer noch forming
  advanceTicks(19);
  assert.equal(c1.state, 'forming');
  assert.equal(completedEvents.length, 0);

  // Am 20. Tick deterministisch fertig
  advanceTicks(1);
  assert.equal(c1.state, 'idle');
  assert.equal(c1.formingUntilBaseTick, 0);
  assert.equal(getEffectiveAttack(c1, null), 12);
  assert.equal(completedEvents.length, 1);
  assert.equal(completedEvents[0].toastText, `${c1.name} formiert und einsatzbereit`);

  // Nach Abschluss wieder beweglich
  const allowedMove = dispatcher.dispatch({
    type: 'MOVE_UNIT',
    faction: 'rome',
    unitId: c1.id,
    targetCol: romePoi.col + 1,
    targetRow: romePoi.row,
  });
  assert.equal(allowedMove.ok, true);

  // Legio-Formierung: exakt 30 Basis-Ticks
  const k2 = unitsModule.spawnUnit({
    name: 'Cohors II',
    faction: 'rome',
    type: 'legion',
    landClass: 'cohors',
    col: romePoi.col,
    row: romePoi.row,
  });
  const mergeLegio = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: c1.id,
    sourceUnitIds: [k2.id],
  });
  assert.equal(mergeLegio.ok, true);
  assert.equal(c1.state, 'forming');
  assert.equal(c1.formingUntilBaseTick, 20 + 30);

  advanceTicks(29);
  assert.equal(c1.state, 'forming');
  advanceTicks(1);
  assert.equal(c1.state, 'idle');
  assert.equal(c1.formingUntilBaseTick, 0);
});

test('5) Helden-Schutz: einzelne heroId bleibt erhalten, zwei verschiedene heroId werden abgelehnt', () => {
  const { unitsModule, dispatcher, romePoi } = createMergeEnv({
    loyalSeatsMajority: true,
  });

  const uHeroA = unitsModule.spawnUnit({
    name: 'Centuria A',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    heroId: 'scipio',
    col: romePoi.col,
    row: romePoi.row,
  });
  const uHeroB = unitsModule.spawnUnit({
    name: 'Centuria B',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    heroId: 'fabius',
    col: romePoi.col + 1,
    row: romePoi.row,
  });
  const uNoHero = unitsModule.spawnUnit({
    name: 'Centuria C',
    faction: 'rome',
    type: 'legion',
    landClass: 'centuria',
    heroId: null,
    col: romePoi.col,
    row: romePoi.row + 1,
  });

  // Zwei verschiedene Helden ablehnen
  const conflict = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: uHeroA.id,
    sourceUnitIds: [uHeroB.id],
  });
  assert.equal(conflict.ok, false);
  assert.equal(
    conflict.reason,
    'Zwei verschiedene Kriegshelden können nicht verschmolzen werden'
  );

  // Einzelner Held (auf Quell-Einheit) wird auf Ziel-Einheit übernommen
  const preserved = dispatcher.dispatch({
    type: 'MERGE_UNITS',
    faction: 'rome',
    targetUnitId: uNoHero.id,
    sourceUnitIds: [uHeroA.id],
  });
  assert.equal(preserved.ok, true);
  assert.equal(uNoHero.heroId, 'scipio');
});
