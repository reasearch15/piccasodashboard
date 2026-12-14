'use strict';

const version = 3;
const games = Object.freeze([
  Object.freeze({"id": "orion_stars", "name": "Orion Stars", "active": true}),
  Object.freeze({"id": "fire_kirin", "name": "Fire Kirin", "active": true}),
  Object.freeze({"id": "juwa", "name": "Juwa", "active": true}),
  Object.freeze({"id": "juwa2", "name": "Juwa2", "active": true}),
  Object.freeze({"id": "ultra_panda", "name": "Ultra Thunder", "active": true}),
  Object.freeze({"id": "vb_link", "name": "Dragon Fury", "active": true}),
  Object.freeze({"id": "mafia", "name": "Mafia", "active": true}),
  Object.freeze({"id": "cash_frenzy", "name": "Cash Frenzy", "active": true}),
  Object.freeze({"id": "vegas_sweeps", "name": "Vegas Sweeps", "active": true}),
  Object.freeze({"id": "milky_way", "name": "Milky Way", "active": true}),
  Object.freeze({"id": "game_vault", "name": "Game Vault", "active": true}),
  Object.freeze({"id": "yolo", "name": "YOLO", "active": true}),
]);

function activeGame(id) {
  return games.find(game => game.active && game.id === id);
}

module.exports = { version, games, activeGame };
