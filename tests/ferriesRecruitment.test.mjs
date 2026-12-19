// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus } from '../src/core/eventBus.js';
import { GameState } from '../src/state/gameState.js';
import { TimeSystem } from '../src/time/timeSystem.js';
import { TIME_CONFIG } from '../src/time/timeConfig.js';
import { MapGrid } from '../src/map/mapGrid.js';
import { EMBARK_TICKS_BEACH, EMBARK_TICKS_PORT, UnitsModule } from '../src/units/unitsModule.js';
import { RecruitmentModule } from '../src/gameplay/recruitmentModule.js';
import { CommandDispatcher } from '../src/core/commandDispatcher.js';
import { RECRUITMENT_CATALOG, SHIP_CLASSES } from '../src/units/unitTypes.js';
import { DILEMMA_COOLDOWN_TICKS } from '../src/gameplay/politicsModule.js';

/**
 * Erstellt ein vollständiges, browserfreies Test-Harness für Schritt 7.
 */
function createHarness() {
  const eventBus = new EventBus();
  const timeSystem = new TimeSystem({ eventBus });
  const gameState = new GameState({ timeSystem, eventBus });
  const mapGrid = new MapGrid();
  const unitsModule = new UnitsModule({ gameState, eventBus, mapGrid, autoSpawn: true });
  const recruitmentModule = new RecruitmentModule({ gameState, mapGrid, unitsModule, eventBus });
  const dispatcher = new CommandDispatcher({ unitsModule, recruitmentModule, eventBus });

  return { eventBus, gameState, timeSystem, mapGrid, unitsModule, recruitmentModule, dispatcher };
}

/**
 * Schaltet die Simulation deterministisch um `ticks` Basis-Ticks weiter (bei Speed 1x).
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

test('Schritt 7 (1): 4. Schiffstyp "transport" ist reine Pool-Einheit ohne Karten-Spawn', () => {
  const { gameState, timeSystem, unitsModule, recruitmentModule, dispatcher } = createHarness();

  // Alle 4 Schiffsklassen im Katalog vorhanden
  assert.deepEqual(
    Object.keys(SHIP_CLASSES).sort(),
    ['liburna', 'quinquereme', 'transport', 'trireme']
  );
  assert.equal(SHIP_CLASSES.transport.isPoolOnly, true);
  assert.equal(RECRUITMENT_CATALOG.transport.costGold, 30);
  assert.equal(RECRUITMENT_CATALOG.transport.buildDays, 3);

  // Direktes Spawnen einer Transportfähre als Karten-Flotte wird verweigert
  const ostiaPort = /** @type {any} */ (unitsModule._mapGrid.getPort('portusOstiae'));
  assert.throws(() => {
    unitsModule.spawnUnit({
      name: 'Illegale Karten-Fähre',
      faction: 'rome',
      type: 'fleet',
      shipClass: 'transport',
      col: ostiaPort.col,
      row: ostiaPort.row,
    });
  }, /Pool-Einheit/);

  const initialUnitCount = unitsModule.getAllUnits().length;
  const startGold = gameState.factions.rome.politics.treasury;
  assert.deepEqual(unitsModule.getTransportPool('rome'), { total: 0, inUse: 0, available: 0 });

  // Auftrag für 1 Transportschiff über CommandDispatcher
  const res = dispatcher.dispatch({
    type: 'RECRUIT_UNIT',
    faction: 'rome',
    itemId: 'transport',
    portId: 'portusOstiae',
  });
  assert.equal(res.ok, true);
  assert.equal(gameState.factions.rome.politics.treasury, startGold - 30);
  assert.equal(recruitmentModule.getQueue('rome').length, 1);

  // Im Pause-Modus darf die Bauzeit nicht ablaufen
  timeSystem.pauseStack.setManualPaused(true);
  for (let i = 0; i < 40; i++) {
    timeSystem.advance(0.2);
  }
  assert.equal(recruitmentModule.getQueue('rome').length, 1);
  assert.equal(unitsModule.getTransportPool('rome').total, 0);

  // Nach 29 Basis-Ticks (2,9 Tage) noch im Bau
  advanceBaseTicks(timeSystem, 29);
  assert.equal(recruitmentModule.getQueue('rome').length, 1);
  assert.equal(unitsModule.getTransportPool('rome').total, 0);

  // Exakt beim 30. Basis-Tick (3,0 Tage) fertig -> Pool +1, KEIN Karten-Spawn
  advanceBaseTicks(timeSystem, 1);
  assert.equal(recruitmentModule.getQueue('rome').length, 0);
  assert.deepEqual(unitsModule.getTransportPool('rome'), { total: 1, inUse: 0, available: 1 });
  assert.equal(unitsModule.getAllUnits().length, initialUnitCount);
});

test('Schritt 7 (2): Bau & Abbruch aller 3 Kriegsschiff-Klassen und römischer Legionen an eigenen Häfen/Städten', () => {
  const { gameState, timeSystem, mapGrid, unitsModule, recruitmentModule, dispatcher } = createHarness();
  gameState.factions.rome.politics.treasury = 500;
  gameState.factions.rome.research.levels.navy = 3;
  gameState.factions.rome.research.levels.army = 3;

  // Abbruch erstattet volle Goldkosten
  const cancelTarget = dispatcher.dispatch({
    type: 'RECRUIT_UNIT',
    faction: 'rome',
    itemId: 'quinquereme',
    portId: 'portusOstiae',
  });
  assert.equal(cancelTarget.ok, true);
  assert.equal(gameState.factions.rome.politics.treasury, 400);

  const cancelled = dispatcher.dispatch({
    type: 'CANCEL_RECRUITMENT',
    faction: 'rome',
    orderId: cancelTarget.order.id,
  });
  assert.equal(cancelled.ok, true);
  assert.equal(gameState.factions.rome.politics.treasury, 500);
  assert.equal(recruitmentModule.getQueue('rome').length, 0);

  // Fremder Hafen (Kothon / Karthago) wird abgelehnt
  const badPort = dispatcher.dispatch({
    type: 'RECRUIT_UNIT',
    faction: 'rome',
    itemId: 'liburna',
    portId: 'kothon',
  });
  assert.equal(badPort.ok, false);
  assert.equal(badPort.reason, 'invalid_port');

  // Alle 3 Kriegsschiff-Klassen + 1 Legion in Auftrag geben
  const rLib = dispatcher.dispatch({
    type: 'RECRUIT_UNIT',
    faction: 'rome',
    itemId: 'liburna',
    portId: 'portusOstiae',
  });
  const rTri = dispatcher.dispatch({
    type: 'RECRUIT_UNIT',
    faction: 'rome',
    itemId: 'trireme',
    portId: 'portusSyracusae',
  });
  const rQui = dispatcher.dispatch({
    type: 'RECRUIT_UNIT',
    faction: 'rome',
    itemId: 'quinquereme',
    portId: 'portusOstiae',
  });
  const rLeg = dispatcher.dispatch({
    type: 'RECRUIT_UNIT',
    faction: 'rome',
    itemId: 'legion',
    cityId: 'syracuse',
  });
  assert.equal(rLib.ok && rTri.ok && rQui.ok && rLeg.ok, true);
  assert.equal(gameState.factions.rome.politics.treasury, 500 - 50 - 70 - 100 - 140);

  // Nach 140 Basis-Ticks (14 Tage) sind alle 4 fertig und auf gültigen Tiles gespawnt
  advanceBaseTicks(timeSystem, 140);
  assert.equal(recruitmentModule.getQueue('rome').length, 0);

  const units = unitsModule.getAllUnits();
  const ostia = /** @type {any} */ (mapGrid.getPort('portusOstiae'));
  const syrPort = /** @type {any} */ (mapGrid.getPort('portusSyracusae'));
  const syrCity = /** @type {any} */ (mapGrid.getCity('syracuse'));

  const spawnedLib = units.find((u) => u.shipClass === 'liburna');
  const spawnedTri = units.find((u) => u.shipClass === 'trireme' && u.id > 2);
  const spawnedQui = units.find((u) => u.shipClass === 'quinquereme');
  const spawnedLeg = units.find((u) => u.type === 'legion' && u.id > 1);

  assert.ok(spawnedLib, 'Liburne gespawnt');
  assert.equal(spawnedLib.currentTile.col, ostia.col);
  assert.equal(spawnedLib.currentTile.row, ostia.row);
  assert.equal(mapGrid.isPassable(spawnedLib.currentTile.col, spawnedLib.currentTile.row, 'sea'), true);

  assert.ok(spawnedTri, 'Trireme in Syrakus-Hafen gespawnt');
  assert.equal(spawnedTri.currentTile.col, syrPort.col);
  assert.equal(spawnedTri.currentTile.row, syrPort.row);

  assert.ok(spawnedQui, 'Quinquereme in Ostia-Hafen gespawnt');
  assert.equal(spawnedQui.currentTile.col, ostia.col);
  assert.equal(spawnedQui.currentTile.row, ostia.row);

  assert.ok(spawnedLeg, 'Neue Legion in Syrakus gespawnt');
  assert.equal(spawnedLeg.currentTile.col, syrCity.col);
  assert.equal(spawnedLeg.currentTile.row, syrCity.row);
  assert.equal(mapGrid.isPassable(spawnedLeg.currentTile.col, spawnedLeg.currentTile.row, 'land'), true);
});

test('Schritt 7 (3): Amphibische Überfahrt reserviert Fähre auf See und gibt sie beim Anlanden wieder frei', () => {
  const { eventBus, timeSystem, mapGrid, unitsModule, dispatcher } = createHarness();
  const legion = /** @type {any} */ (unitsModule.getUnitById(1));
  const syracuse = /** @type {any} */ (mapGrid.getCity('syracuse'));
  const carthage = /** @type {any} */ (mapGrid.getCity('carthage'));
  const ostiaPort = /** @type {any} */ (mapGrid.getPort('portusOstiae'));

  // Ohne Fähren: Sizilien und Meer werden mit needsTransport abgelehnt (kompatibel zu Schritt 3A)
  const noFerrySicily = dispatcher.dispatch({
    type: 'MOVE_UNIT',
    faction: 'rome',
    unitId: legion.id,
    targetCol: syracuse.col,
    targetRow: syracuse.row,
  });
  assert.equal(noFerrySicily.ok, false);
  assert.equal(noFerrySicily.reason, 'unreachable');
  assert.equal(noFerrySicily.needsTransport, true);

  const noFerrySea = dispatcher.dispatch({
    type: 'MOVE_UNIT',
    faction: 'rome',
    unitId: legion.id,
    targetCol: ostiaPort.col,
    targetRow: ostiaPort.row,
  });
  assert.equal(noFerrySea.ok, false);
  assert.equal(noFerrySea.reason, 'impassable');
  assert.equal(noFerrySea.needsTransport, true);

  // 1 Fähre in den Pool hinzufügen -> Überfahrt nach Sizilien wird möglich
  unitsModule.addTransports('rome', 1);
  assert.deepEqual(unitsModule.getTransportPool('rome'), { total: 1, inUse: 0, available: 1 });

  const moveSicily = dispatcher.dispatch({
    type: 'MOVE_UNIT',
    faction: 'rome',
    unitId: legion.id,
    targetCol: syracuse.col,
    targetRow: syracuse.row,
  });
  assert.equal(moveSicily.ok, true);
  assert.equal(moveSicily.usesWater, true);

  // Zweite Legion in Rom spawnen, um Fähren-Knappheit während Legion 1 auf See zu prüfen
  const romeCity = /** @type {any} */ (mapGrid.getCity('rome'));
  const legion2 = unitsModule.spawnUnit({
    name: 'Legio II Test',
    faction: 'rome',
    type: 'legion',
    col: romeCity.col,
    row: romeCity.row,
  });

  let sawEmbarkedOnWater = false;
  let sawSecondLegionBlockedWhileBusy = false;
  let shortageEvents = 0;
  eventBus.on('units:transportShortage', () => {
    shortageEvents += 1;
  });

  // Simulieren bis Legion 1 in Syrakus angekommen ist (max. 400 Basis-Ticks)
  for (let t = 0; t < 400; t++) {
    advanceBaseTicks(timeSystem, 1);

    if (legion.isEmbarked) {
      const pool = unitsModule.getTransportPool('rome');
      assert.equal(pool.inUse, 1);
      assert.equal(pool.available, 0);
      sawEmbarkedOnWater = true;

      if (!sawSecondLegionBlockedWhileBusy) {
        const blockedRes = dispatcher.dispatch({
          type: 'MOVE_UNIT',
          faction: 'rome',
          unitId: legion2.id,
          targetCol: syracuse.col,
          targetRow: syracuse.row,
        });
        assert.equal(blockedRes.ok, false);
        assert.equal(blockedRes.needsTransport, true);
        assert.equal(blockedRes.availableTransports, 0);
        sawSecondLegionBlockedWhileBusy = true;
      }
    }

    if (legion.state === 'idle') break;
  }

  assert.equal(sawEmbarkedOnWater, true, 'Legion 1 muss sich auf See eingeschifft haben');
  assert.equal(
    sawSecondLegionBlockedWhileBusy,
    true,
    'Legion 2 muss bei 0 freien Fähren blockiert worden sein'
  );
  assert.equal(legion.currentTile.col, syracuse.col);
  assert.equal(legion.currentTile.row, syracuse.row);
  assert.equal(legion.isEmbarked, false, 'Legion 1 muss nach Anlanden ausgeschifft sein');
  assert.deepEqual(
    unitsModule.getTransportPool('rome'),
    { total: 1, inUse: 0, available: 1 },
    'Fähre muss nach Anlanden wieder frei im Pool sein'
  );

  // Jetzt direkt weiter von Sizilien nach Karthago mit derselben wieder freien Fähre
  const moveCarthage = dispatcher.dispatch({
    type: 'MOVE_UNIT',
    faction: 'rome',
    unitId: legion.id,
    targetCol: carthage.col,
    targetRow: carthage.row,
  });
  assert.equal(moveCarthage.ok, true);
  assert.equal(moveCarthage.usesWater, true);

  for (let t = 0; t < 400; t++) {
    advanceBaseTicks(timeSystem, 1);
    if (legion.state === 'idle') break;
  }
  assert.equal(legion.currentTile.col, carthage.col);
  assert.equal(legion.currentTile.row, carthage.row);
  assert.equal(legion.isEmbarked, false);
  assert.deepEqual(unitsModule.getTransportPool('rome'), { total: 1, inUse: 0, available: 1 });

  // Konkurrenz am Ufer: Beide Legionen starten gleichzeitig bei nur 1 freien Fähre -> eine stoppt sauber mit Shortage-Event
  const legA = unitsModule.spawnUnit({
    name: 'Legio III Ufer-A',
    faction: 'rome',
    type: 'legion',
    col: romeCity.col,
    row: romeCity.row,
  });
  const legB = unitsModule.spawnUnit({
    name: 'Legio IV Ufer-B',
    faction: 'rome',
    type: 'legion',
    col: romeCity.col,
    row: romeCity.row,
  });
  assert.equal(
    dispatcher.dispatch({
      type: 'MOVE_UNIT',
      faction: 'rome',
      unitId: legA.id,
      targetCol: ostiaPort.col,
      targetRow: ostiaPort.row,
    }).ok,
    true
  );
  assert.equal(
    dispatcher.dispatch({
      type: 'MOVE_UNIT',
      faction: 'rome',
      unitId: legB.id,
      targetCol: ostiaPort.col,
      targetRow: ostiaPort.row,
    }).ok,
    true
  );

  advanceBaseTicks(timeSystem, 60);
  assert.equal(shortageEvents >= 1, true, 'Zweite Legion am Ufer muss Transport-Engpass auslösen');
  assert.equal(unitsModule.getTransportPool('rome').inUse <= 1, true);
});

test('Schritt 8b (4): Einschiffen am Seehafen ist deutlich schneller als am Nicht-Hafen + seltene Politik-Debatten', () => {
  const { timeSystem, mapGrid, unitsModule, dispatcher } = createHarness();
  unitsModule.addTransports('rome', 3);

  assert.equal(EMBARK_TICKS_PORT < EMBARK_TICKS_BEACH, true);
  assert.equal(DILEMMA_COOLDOWN_TICKS >= 560, true, 'Politik-Debatten-Cooldown muss >= 560 Basis-Ticks betragen');

  // 1) Angrenzendes Land-Tile direkt neben Portus Ostiae (Seehafen) suchen
  const ostiaPort = /** @type {any} */ (mapGrid.getPort('portusOstiae'));
  let portShore = null;
  for (let dr = -1; dr <= 1 && !portShore; dr++) {
    for (let dc = -1; dc <= 1 && !portShore; dc++) {
      const c = ostiaPort.col + dc;
      const r = ostiaPort.row + dr;
      if (mapGrid.isPassable(c, r, 'land') && mapGrid.isNearPort(c, r)) {
        portShore = { col: c, row: r };
      }
    }
  }
  assert.ok(portShore, 'Hafen-Ufer neben Portus Ostiae gefunden');

  // 2) Wildes Küsten-Tile (Land neben See, aber KEIN Hafen in der Nähe) suchen
  let wildShore = null;
  let wildSea = null;
  for (let r = 35; r < 90 && !wildShore; r++) {
    for (let c = 35; c < 95 && !wildShore; c++) {
      if (!mapGrid.isPassable(c, r, 'land') || mapGrid.isNearPort(c, r)) continue;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dc === 0 && dr === 0) continue;
          if (Math.abs(dc) + Math.abs(dr) !== 1) continue;
          const sc = c + dc;
          const sr = r + dr;
          if (mapGrid.isPassable(sc, sr, 'sea') && !mapGrid.isPortTile(sc, sr)) {
            wildShore = { col: c, row: r };
            wildSea = { col: sc, row: sr };
            break;
          }
        }
        if (wildShore) break;
      }
    }
  }
  assert.ok(wildShore && wildSea, 'Wildes Nicht-Hafen-Küsten-Tile gefunden');

  const portLegion = unitsModule.spawnUnit({
    name: 'Legio Hafen',
    faction: 'rome',
    type: 'legion',
    col: portShore.col,
    row: portShore.row,
  });
  const beachLegion = unitsModule.spawnUnit({
    name: 'Legio Strand',
    faction: 'rome',
    type: 'legion',
    col: wildShore.col,
    row: wildShore.row,
  });

  // Beide erhalten gleichzeitig Befehl aufs direkt angrenzende See-Tile
  assert.equal(
    dispatcher.dispatch({
      type: 'MOVE_UNIT',
      faction: 'rome',
      unitId: portLegion.id,
      targetCol: ostiaPort.col,
      targetRow: ostiaPort.row,
    }).ok,
    true
  );
  assert.equal(
    dispatcher.dispatch({
      type: 'MOVE_UNIT',
      faction: 'rome',
      unitId: beachLegion.id,
      targetCol: wildSea.col,
      targetRow: wildSea.row,
    }).ok,
    true
  );

  // Tick 1: beide starten ihre Verladung (Fähren vorreserviert)
  advanceBaseTicks(timeSystem, 1);
  assert.equal(portLegion.embarkingAtPort, true);
  assert.equal(beachLegion.embarkingAtPort, false);
  assert.equal(portLegion.isEmbarked, false);
  assert.equal(beachLegion.isEmbarked, false);

  // Nach EMBARK_TICKS_PORT weiteren Ticks ist die Hafen-Legion bereits eingeschifft, die Strand-Legion noch NICHT!
  advanceBaseTicks(timeSystem, EMBARK_TICKS_PORT);
  assert.equal(portLegion.isEmbarked, true, 'Hafen-Legion muss nach EMBARK_TICKS_PORT eingeschifft sein');
  assert.equal(beachLegion.isEmbarked, false, 'Strand-Legion darf noch nicht eingeschifft sein');

  // Abbruch der Strand-Legion während des Verladens gibt vorreservierte Fähre sofort wieder frei
  const beforeCancelInUse = unitsModule.getTransportPool('rome').inUse;
  assert.equal(
    dispatcher.dispatch({ type: 'CANCEL_ORDER', faction: 'rome', unitId: beachLegion.id }).ok,
    true
  );
  assert.equal(beachLegion.embarkReadyAtTick, 0);
  assert.equal(unitsModule.getTransportPool('rome').inUse, beforeCancelInUse - 1);

  // Erneuter Befehl für Strand-Legion -> nach 1 + EMBARK_TICKS_BEACH Ticks erfolgreich eingeschifft
  assert.equal(
    dispatcher.dispatch({
      type: 'MOVE_UNIT',
      faction: 'rome',
      unitId: beachLegion.id,
      targetCol: wildSea.col,
      targetRow: wildSea.row,
    }).ok,
    true
  );
  advanceBaseTicks(timeSystem, 1 + EMBARK_TICKS_BEACH);
  assert.equal(beachLegion.isEmbarked, true, 'Strand-Legion muss nach EMBARK_TICKS_BEACH eingeschifft sein');
});

