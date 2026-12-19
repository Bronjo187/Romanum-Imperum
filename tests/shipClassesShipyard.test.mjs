// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { SeededPRNG } from '../src/core/prng.js';
import { CommandDispatcher } from '../src/core/commandDispatcher.js';
import { TimeSystem } from '../src/time/timeSystem.js';
import { GameState } from '../src/state/gameState.js';
import { MapGrid } from '../src/map/mapGrid.js';
import { FogOfWarModule } from '../src/fog/fogOfWar.js';
import {
  SHIP_CLASSES,
  applyShipClassStats,
} from '../src/units/unitTypes.js';
import {
  UnitsModule,
  computePatrolTileBudget,
} from '../src/units/unitsModule.js';
import {
  CampaignModule,
  getEffectiveAttack,
} from '../src/gameplay/campaignModule.js';

function createHarness() {
  const eventBus = new EventBus();
  const timeSystem = new TimeSystem({ eventBus });
  const gameState = new GameState({ timeSystem, eventBus });
  const mapGrid = new MapGrid();
  const unitsModule = new UnitsModule({ gameState, eventBus, mapGrid, autoSpawn: true });
  const prng = new SeededPRNG(gameState.prngState, gameState);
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
  const fogOfWar = new FogOfWarModule({ gameState, mapGrid, unitsModule, eventBus });
  campaignModule.setFogOfWar(fogOfWar);

  const dispatcher = new CommandDispatcher({
    unitsModule,
    campaignModule,
    eventBus,
  });

  return { eventBus, timeSystem, gameState, mapGrid, unitsModule, campaignModule, fogOfWar, dispatcher };
}

/**
 * @param {TimeSystem} timeSystem
 * @param {number} ticks
 */
function advanceBaseTicks(timeSystem, ticks) {
  timeSystem.pauseStack.setManualPaused(false);
  timeSystem.setSpeedLevel(1);
  const target = timeSystem.getSnapshot().ticks.base + ticks;
  let guard = 0;
  while (timeSystem.getSnapshot().ticks.base < target && guard < ticks * 20 + 20) {
    timeSystem.advance(0.05);
    guard += 1;
  }
}

test('Schiffstypen (1): applyShipClassStats setzt exakte Klassenwerte, fogDirty, Patrol-Budget & shipCount-Skalierung', () => {
  const { gameState, unitsModule, fogOfWar, timeSystem } = createHarness();
  const fleet = /** @type {any} */ (unitsModule.getUnitById(2));
  assert.ok(fleet, 'Start-Flottille Classis Tyrrhena existiert');

  // Start-Flottille nutzt Default 'trireme'
  assert.equal(fleet.shipClass, 'trireme');
  assert.equal(fleet.maxHp, 120);
  assert.equal(fleet.hp, 120);
  assert.equal(fleet.attack, 16);
  assert.equal(fleet.visionRadius, 8);
  assert.equal(fleet.speedTilesPerDay, 6.0);
  assert.equal(fleet.upkeepPerDay, 2);
  assert.equal(computePatrolTileBudget(fleet.shipClass, fleet.shipCount), 50);

  // Erwartete Werte aller 3 Kampfschiff-Klassen prüfen
  const expected = {
    liburna: {
      role: 'Aufklärer & Piratenjäger',
      maxHp: 85,
      attack: 12,
      visionRadius: 10,
      speedTilesPerDay: 7.0,
      upkeepPerDay: 1,
      buildCost: 45,
      buildTicks: 50,
      patrolBudget: 70,
    },
    trireme: {
      role: 'Allround-Kriegsschiff',
      maxHp: 120,
      attack: 16,
      visionRadius: 8,
      speedTilesPerDay: 6.0,
      upkeepPerDay: 2,
      buildCost: 75,
      buildTicks: 90,
      patrolBudget: 50,
    },
    quinquereme: {
      role: 'Schweres Schlachtschiff',
      maxHp: 190,
      attack: 26,
      visionRadius: 6,
      speedTilesPerDay: 4.8,
      upkeepPerDay: 4,
      buildCost: 130,
      buildTicks: 140,
      patrolBudget: 35,
    },
  };

  for (const [key, exp] of Object.entries(expected)) {
    const spec = SHIP_CLASSES[/** @type {'liburna' | 'trireme' | 'quinquereme'} */ (key)];
    assert.equal(spec.role, exp.role);
    assert.equal(spec.buildCost, exp.buildCost);
    assert.equal(spec.buildTicks, exp.buildTicks);

    applyShipClassStats(fleet, /** @type {'liburna' | 'trireme' | 'quinquereme'} */ (key), {
      isNew: true,
      gameState,
    });
    assert.equal(fleet.shipClass, key);
    assert.equal(fleet.maxHp, exp.maxHp);
    assert.equal(fleet.hp, exp.maxHp);
    assert.equal(fleet.attack, exp.attack);
    assert.equal(fleet.visionRadius, exp.visionRadius);
    assert.equal(fleet.speedTilesPerDay, exp.speedTilesPerDay);
    assert.equal(fleet.upkeepPerDay, exp.upkeepPerDay);
    assert.equal(computePatrolTileBudget(fleet.shipClass, 1), exp.patrolBudget);
  }

  // Klassenwechsel mit aktiver Patrouillenzone + halben HP + fogDirty
  const patrolRes = unitsModule.issuePatrolZoneOrder(
    fleet.id,
    fleet.currentTile.col,
    fleet.currentTile.row
  );
  assert.equal(patrolRes.ok, true);
  assert.equal(fleet.patrolZone.tileBudget, 35);

  fleet.hp = 95; // 50 % von 190 (Quinquereme)
  const fogUpdatesBefore = gameState.factions.rome.fogOfWar.updateCount;
  const switchRes = unitsModule.setFleetConfig(fleet.id, { shipClass: 'liburna' });
  assert.equal(switchRes.ok, true);
  assert.equal(fleet.maxHp, 85);
  assert.equal(fleet.hp, 43); // proportional: Math.round(0.5 * 85) === 43
  assert.equal(fleet.visionRadius, 10);
  assert.equal(gameState.factions.rome.fogOfWar.fogDirty, true);
  assert.equal(fleet.patrolZone.tileBudget, 70);

  // Nach 1 Basis-Tick wird der Kriegsnebel neu berechnet
  advanceBaseTicks(timeSystem, 1);
  assert.ok(gameState.factions.rome.fogOfWar.updateCount > fogUpdatesBefore);
  assert.equal(fogOfWar.isTileVisible('rome', fleet.currentTile.col, fleet.currentTile.row), true);

  // shipCount-Skalierung im Kampf (baseAttack * (1 + 0.25 * (shipCount - 1))) bleibt erhalten
  unitsModule.setFleetConfig(fleet.id, { shipClass: 'quinquereme', shipCount: 3 });
  const effAtk = getEffectiveAttack(fleet, gameState.factions.rome);
  assert.equal(effAtk, 26 * (1 + 0.25 * (3 - 1)));
});

test('Schiffstypen (2): BUILD_SHIP validiert Gold & Hafen, baut sequenziell per Integer-Tick und spawnt sauber an ostiaPort', () => {
  const { eventBus, timeSystem, gameState, mapGrid, unitsModule, dispatcher } = createHarness();
  const ostia = /** @type {any} */ (mapGrid.getPoi('ostiaPort'));
  assert.ok(ostia);

  // 1) Ablehnung bei zu wenig Gold
  gameState.factions.rome.politics.treasury = 40;
  const tooPoor = dispatcher.dispatch({
    type: 'BUILD_SHIP',
    faction: 'rome',
    portId: 'ostiaPort',
    shipClass: 'liburna',
  });
  assert.equal(tooPoor.ok, false);
  assert.equal(tooPoor.reason, 'Nicht genug Gold');
  assert.equal(gameState.factions.rome.politics.treasury, 40);
  assert.equal(gameState.factions.rome.shipyardQueue.length, 0);

  // Fremder Hafen wird abgelehnt
  gameState.factions.rome.politics.treasury = 300;
  const badPort = dispatcher.dispatch({
    type: 'BUILD_SHIP',
    faction: 'rome',
    portId: 'kothon',
    shipClass: 'liburna',
  });
  assert.equal(badPort.ok, false);
  assert.equal(gameState.factions.rome.politics.treasury, 300);

  // 2) Zwei sequenzielle Bauaufträge an ostiaPort (Liburne: 45 Gold / 50 Ticks, Quinquereme: 130 Gold / 140 Ticks)
  /** @type {any[]} */
  const completedEvents = [];
  eventBus.on('shipyard:completed', (payload) => completedEvents.push(payload));

  const order1 = dispatcher.dispatch({
    type: 'BUILD_SHIP',
    faction: 'rome',
    portId: 'ostiaPort',
    shipClass: 'liburna',
  });
  assert.equal(order1.ok, true);
  assert.equal(gameState.factions.rome.politics.treasury, 300 - 45);
  assert.equal(order1.order.readyAtBaseTick, 50);

  gameState.factions.rome.research.levels.navy = 3;
  const order2 = dispatcher.dispatch({
    type: 'BUILD_SHIP',
    faction: 'rome',
    portId: 'ostiaPort',
    shipClass: 'quinquereme',
  });
  assert.equal(order2.ok, true);
  assert.equal(gameState.factions.rome.politics.treasury, 300 - 45 - 130);
  // Sequenzielle Werft-Schlange: 50 + 140 === 190
  assert.equal(order2.order.readyAtBaseTick, 190);
  assert.equal(gameState.factions.rome.shipyardQueue.length, 2);

  // Während Pause darf kein Bau voranschreiten
  timeSystem.pauseStack.setManualPaused(true);
  for (let i = 0; i < 30; i++) {
    timeSystem.advance(0.2);
  }
  assert.equal(gameState.factions.rome.shipyardQueue.length, 2);
  assert.equal(completedEvents.length, 0);

  // Nach 49 Ticks: Liburne noch nicht fertig
  advanceBaseTicks(timeSystem, 49);
  assert.equal(gameState.factions.rome.shipyardQueue.length, 2);
  assert.equal(completedEvents.length, 0);

  // Exakt bei Tick 50: Liburne fertig und gespawnt
  advanceBaseTicks(timeSystem, 1);
  assert.equal(gameState.factions.rome.shipyardQueue.length, 1);
  assert.equal(completedEvents.length, 1);

  const liburna = completedEvents[0].unit;
  assert.equal(liburna.faction, 'rome');
  assert.equal(liburna.type, 'fleet');
  assert.equal(liburna.domain, 'sea');
  assert.equal(liburna.allegiance, 'senate');
  assert.equal(liburna.shipClass, 'liburna');
  assert.equal(liburna.hp, 85);
  assert.equal(liburna.maxHp, 85);
  assert.equal(liburna.attack, 12);
  assert.equal(liburna.visionRadius, 10);
  assert.equal(liburna.upkeepPerDay, 1);
  assert.equal(liburna.state, 'idle');
  assert.equal(liburna.prevPos.x, liburna.currPos.x);
  assert.equal(liburna.prevPos.y, liburna.currPos.y);
  assert.equal(liburna.currentTile.col, ostia.col);
  assert.equal(liburna.currentTile.row, ostia.row);
  assert.equal(mapGrid.isPassable(liburna.currentTile.col, liburna.currentTile.row, 'sea'), true);

  // Nach weiteren 140 Ticks (Tick 190): Quinquereme fertig und gespawnt
  advanceBaseTicks(timeSystem, 140);
  assert.equal(gameState.factions.rome.shipyardQueue.length, 0);
  assert.equal(completedEvents.length, 2);

  const quinq = completedEvents[1].unit;
  assert.equal(quinq.shipClass, 'quinquereme');
  assert.equal(quinq.hp, 190);
  assert.equal(quinq.maxHp, 190);
  assert.equal(quinq.attack, 26);
  assert.equal(quinq.visionRadius, 6);
  assert.equal(quinq.upkeepPerDay, 4);
  assert.equal(quinq.state, 'idle');
  assert.equal(quinq.prevPos.x, quinq.currPos.x);
  assert.equal(quinq.prevPos.y, quinq.currPos.y);
  assert.equal(mapGrid.isPassable(quinq.currentTile.col, quinq.currentTile.row, 'sea'), true);
  assert.ok(unitsModule.getUnitById(quinq.id), 'Neue Flottille ist im UnitsModule registriert');
});
