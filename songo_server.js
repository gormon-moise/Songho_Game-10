const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json()); // Built-in bodyParser

/* §02 STRUCTURES DE DONNÉES */
const rooms = new Map();
const sseClients = new Map(); // roomId -> Set of { id: clientId, res: response }

const NUM_CELLS = 14;
const SEEDS_PER_CELL = 5;
const WIN_SCORE = 40;

const SUD_CELLS = [0, 1, 2, 3, 4, 5, 6];
const NORD_CELLS = [7, 8, 9, 10, 11, 12, 13];
const SUD_CIRCUIT = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
const NORD_CIRCUIT = [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0];

/* §03 UTILITAIRES */
function generateId() {
    return uuidv4();
}

function cloneBoard(board) {
    return [...board];
}

function getPlayerCells(player) {
    return player === 'SUD' ? SUD_CELLS : NORD_CELLS;
}

function getCircuit(player) {
    return player === 'SUD' ? SUD_CIRCUIT : NORD_CIRCUIT;
}

function getAdversary(player) {
    return player === 'SUD' ? 'NORD' : 'SUD';
}

function getAdversaryCells(player) {
    return player === 'SUD' ? NORD_CELLS : SUD_CELLS;
}

function getCell1Adversary(player) {
    return player === 'SUD' ? 7 : 6;
}

/* §04 LOGIQUE — DISTRIBUTION */
function sowSeeds(board, cellIdx, player) {
    let newBoard = cloneBoard(board);
    let seeds = newBoard[cellIdx];
    newBoard[cellIdx] = 0;
    
    let is13Plus = (seeds > 13);
    let fullTour = is13Plus;
    let pos = cellIdx;
    let circuit = getCircuit(player);
    let idxDepart = circuit.indexOf(cellIdx);

    for (let i = 0; i < seeds; i++) {
        idxDepart = (idxDepart + 1) % NUM_CELLS;
        let currentPos = circuit[idxDepart];
        
        if (is13Plus && currentPos === cellIdx) {
            // Sauter la case de départ
            idxDepart = (idxDepart + 1) % NUM_CELLS;
            currentPos = circuit[idxDepart];
        }
        
        newBoard[currentPos]++;
        pos = currentPos;
    }

    return { newBoard, lastCell: pos, fullTour };
}

/* §05 LOGIQUE — CAPTURES */
function calculateCaptures(board, lastCell, player, fullTour) {
    let newBoard = cloneBoard(board);
    let captured = 0;
    let advCamp = getAdversaryCells(player);
    let cell1Adv = getCell1Adversary(player);

    if (!advCamp.includes(lastCell)) return { board: newBoard, captured: 0 };

    // Règle des 14+ se terminant en case 1
    if (lastCell === cell1Adv && fullTour) {
        newBoard[cell1Adv]--;
        return { board: newBoard, captured: 1 };
    }

    // Pas de capture directe en case 1
    if (lastCell === cell1Adv) return { board: newBoard, captured: 0 };

    let pos = lastCell;
    
    // Prise en chaîne (vers la gauche du joueur = sens inverse de la distribution)
    while (advCamp.includes(pos)) {
        let val = newBoard[pos];
        if (val >= 2 && val <= 4) {
            captured += val;
            newBoard[pos] = 0;
            pos = getPreviousCellInAdvCamp(pos, player);
        } else {
            break;
        }
    }

    return { board: newBoard, captured };
}

function getPreviousCellInAdvCamp(pos, player) {
    if (player === 'SUD') {
        return (pos > 7 && pos <= 13) ? pos - 1 : -1;
    } else {
        return (pos >= 0 && pos < 6) ? pos + 1 : -1;
    }
}

/* §06 LOGIQUE — RÈGLES */
function checkSolidarity(gameState, player) {
    const advCamp = getAdversaryCells(player);
    const totalAdv = advCamp.reduce((sum, c) => sum + gameState.board[c], 0);
    
    if (totalAdv > 0) return { required: false };

    const myCamp = getPlayerCells(player);
    let maxSent = 0;
    let movesSending7OrMore = [];
    let bestMove = null;

    for (let cell of myCamp) {
        if (gameState.board[cell] === 0) continue;
        let sim = sowSeeds(gameState.board, cell, player);
        let sent = advCamp.reduce((sum, c) => sum + sim.newBoard[c], 0);
        
        if (sent >= 7) movesSending7OrMore.push(cell);
        if (sent > maxSent) { maxSent = sent; bestMove = cell; }
    }

    if (movesSending7OrMore.length > 0) {
        return { required: true, possibleMoves: movesSending7OrMore, sufficient: true };
    }
    if (bestMove !== null) {
        return { required: true, possibleMoves: [bestMove], sufficient: false };
    }
    
    return { required: true, possibleMoves: [], endGame: true };
}

function checkForbidden(gameState, cellIdx, player) {
    const cell7 = player === 'SUD' ? 6 : 7;
    if (cellIdx === cell7 && (gameState.board[cellIdx] === 1 || gameState.board[cellIdx] === 2)) {
        return { forbidden: true, reason: "Case 7 avec 1 ou 2 graines interdite" };
    }
    return { forbidden: false };
}

/* §07 LOGIQUE — FIN DE PARTIE */
function checkEndGame(gs) {
    const total = gs.board.reduce((a, b) => a + b, 0);
    if (total < 10) {
        return { over: true, reason: 'Moins de 10 graines' };
    }
    if (gs.scores.SUD >= WIN_SCORE) return { over: true, winner: 'SUD', reason: 'SUD a atteint 40 graines' };
    if (gs.scores.NORD >= WIN_SCORE) return { over: true, winner: 'NORD', reason: 'NORD a atteint 40 graines' };

    const solCheck = checkSolidarity(gs, gs.currentPlayer);
    if (solCheck.endGame) {
        return { over: true, reason: 'Solidarité impossible' };
    }

    return { over: false };
}

/* §08 LOGIQUE — TOURS */
function processMove(roomId, playerId, cellIdx) {
    const room = rooms.get(roomId);
    if (!room) return { error: true, code: 'ROOM_NOT_FOUND', message: 'Salle introuvable' };

    const gs = room.gameState;
    
    if (gs.phase !== 'PLAYING') return { error: true, code: 'GAME_NOT_ACTIVE', message: 'Partie non active' };
    
    let playerRole = null;
    if (room.players.SUD === playerId) playerRole = 'SUD';
    else if (room.players.NORD === playerId) playerRole = 'NORD';

    if (!playerRole) return { error: true, code: 'NOT_A_PLAYER', message: 'Vous n\'êtes pas joueur' };
    if (gs.currentPlayer !== playerRole) return { error: true, code: 'NOT_YOUR_TURN', message: 'Ce n\'est pas votre tour' };

    if (!getPlayerCells(playerRole).includes(cellIdx)) return { error: true, code: 'WRONG_CAMP', message: 'Case adverse interdite' };
    if (gs.board[cellIdx] === 0) return { error: true, code: 'EMPTY_CELL', message: 'Case vide' };

    const solCheck = checkSolidarity(gs, playerRole);
    let giveToAdv = false;
    
    if (solCheck.required && !solCheck.endGame) {
        if (!solCheck.possibleMoves.includes(cellIdx)) {
            return { error: true, code: 'SOLIDARITY_REQUIRED', message: 'Solidarité requise' };
        }
        const cell7 = playerRole === 'SUD' ? 6 : 7;
        if (cellIdx === cell7 && (gs.board[cellIdx] === 1 || gs.board[cellIdx] === 2)) {
            giveToAdv = true;
        }
    }

    if (!giveToAdv) {
        const forbidCheck = checkForbidden(gs, cellIdx, playerRole);
        if (forbidCheck.forbidden) return { error: true, code: 'FORBIDDEN_CASE7', message: forbidCheck.reason };
    }

    const distResult = sowSeeds(gs.board, cellIdx, playerRole);
    
    let capturedSeeds = 0;
    let finalBoard = distResult.newBoard;

    if (giveToAdv) {
        gs.scores[getAdversary(playerRole)] += gs.board[cellIdx];
        finalBoard = distResult.newBoard;
    } else {
        const capResult = calculateCaptures(distResult.newBoard, distResult.lastCell, playerRole, distResult.fullTour);
        const advCamp = getAdversaryCells(playerRole);
        const totalAdvAfter = advCamp.reduce((sum, c) => sum + capResult.board[c], 0);
        
        if (totalAdvAfter === 0 && capResult.captured > 0) {
            finalBoard = distResult.newBoard;
        } else {
            finalBoard = capResult.board;
            capturedSeeds = capResult.captured;
        }
    }

    gs.board = finalBoard;
    gs.scores[playerRole] += capturedSeeds;
    
    gs.lastMove = {
        player: playerRole,
        caseIndex: cellIdx,
        captured: capturedSeeds,
        timestamp: new Date().toISOString()
    };
    gs.moveHistory.push(gs.lastMove);
    gs.moveCount++;
    gs.lastActivity = new Date();

    const endCheck = checkEndGame(gs);
    if (endCheck.over) {
        if (endCheck.reason === 'Moins de 10 graines' || endCheck.reason === 'Solidarité impossible') {
             let sudRem = SUD_CELLS.reduce((s,c)=>s+gs.board[c], 0);
             let nordRem = NORD_CELLS.reduce((s,c)=>s+gs.board[c], 0);
             gs.scores.SUD += sudRem;
             gs.scores.NORD += nordRem;
             gs.board.fill(0);
        }
        gs.phase = 'GAME_OVER';
        gs.resultat = endCheck;
    } else {
        gs.currentPlayer = getAdversary(playerRole);
    }

    broadcastToRoom(roomId);
    return { ok: true, newState: filterGameState(gs, roomId) };
}

/* §09 GESTION DES SALLES */
function createRoom(playerName) {
    const roomId = generateId().substring(0, 8);
    const playerId = generateId();
    
    const room = {
        id: roomId,
        players: { SUD: playerId, NORD: null },
        names: { SUD: playerName, NORD: null },
        spectators: [],
        createdAt: new Date(),
        gameState: {
            board: Array(NUM_CELLS).fill(SEEDS_PER_CELL),
            scores: { SUD: 0, NORD: 0 },
            currentPlayer: 'SUD',
            phase: 'WAITING',
            lastMove: null,
            moveHistory: [],
            moveCount: 0,
            chat: [],
            lastActivity: new Date()
        }
    };
    
    rooms.set(roomId, room);
    return { roomId, playerId, role: 'SUD' };
}

function joinRoom(roomId, playerName) {
    const room = rooms.get(roomId);
    if (!room) return { error: true, code: 'NOT_FOUND' };
    if (room.players.NORD) return { error: true, code: 'ROOM_FULL' };
    
    const playerId = generateId();
    room.players.NORD = playerId;
    room.names.NORD = playerName;
    room.gameState.phase = 'PLAYING';
    room.gameState.lastActivity = new Date();
    
    broadcastToRoom(roomId);
    return { roomId, playerId, role: 'NORD' };
}

function filterGameState(gs, roomId) {
    const room = rooms.get(roomId);
    return {
        roomId,
        phase: gs.phase,
        board: gs.board,
        scores: gs.scores,
        currentPlayer: gs.currentPlayer,
        lastMove: gs.lastMove,
        moveCount: gs.moveCount,
        chat: gs.chat,
        players: {
            SUD: { name: room.names.SUD },
            NORD: { name: room.names.NORD }
        },
        resultat: gs.resultat
    };
}

/* §10 SSE — DIFFUSION */
function addSSEClient(roomId, clientId, res) {
    if (!sseClients.has(roomId)) {
        sseClients.set(roomId, new Set());
    }
    sseClients.get(roomId).add({ id: clientId, res });
}

function removeSSEClient(roomId, clientId) {
    if (sseClients.has(roomId)) {
        const clients = sseClients.get(roomId);
        for (let client of clients) {
            if (client.id === clientId) {
                clients.delete(client);
                break;
            }
        }
        if (clients.size === 0) sseClients.delete(roomId);
    }
}

function broadcastToRoom(roomId) {
    const room = rooms.get(roomId);
    if (!room) return;
    
    const stateStr = JSON.stringify(filterGameState(room.gameState, roomId));
    if (sseClients.has(roomId)) {
        sseClients.get(roomId).forEach(client => {
            try {
                client.res.write(`data: ${stateStr}\n\n`);
            } catch (e) {}
        });
    }
}

/* §11 ROUTE POST /rooms */
app.post('/rooms', (req, res) => {
    const { playerName } = req.body;
    if (!playerName) return res.status(400).json({ error: 'playerName required' });
    const result = createRoom(playerName);
    res.json(result);
});

/* §12 ROUTE POST /rooms/:id/join */
app.post('/rooms/:id/join', (req, res) => {
    const { playerName } = req.body;
    const roomId = req.params.id;
    const result = joinRoom(roomId, playerName);
    if (result.error) return res.status(400).json(result);
    res.json(result);
});

/* §13 ROUTE GET /rooms/:id/state */
app.get('/rooms/:id/state', (req, res) => {
    const room = rooms.get(req.params.id);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    res.json(filterGameState(room.gameState, req.params.id));
});

/* §14 ROUTE POST /rooms/:id/move */
app.post('/rooms/:id/move', (req, res) => {
    const { playerId, caseIndex } = req.body;
    const result = processMove(req.params.id, playerId, caseIndex);
    if (result.error) return res.status(400).json(result);
    res.json(result);
});

/* §15 ROUTE GET /rooms/:id/events */
app.get('/rooms/:id/events', (req, res) => {
    const roomId = req.params.id;
    const room = rooms.get(roomId);
    if (!room) return res.status(404).end();

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    
    const clientId = generateId();
    addSSEClient(roomId, clientId, res);

    res.write(`data: ${JSON.stringify(filterGameState(room.gameState, roomId))}\n\n`);

    req.on('close', () => {
        removeSSEClient(roomId, clientId);
    });
});

/* §16 ROUTE POST /rooms/:id/chat */
app.post('/rooms/:id/chat', (req, res) => {
    const { playerId, message } = req.body;
    const room = rooms.get(req.params.id);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    
    let playerRole = 'Spectateur';
    if (room.players.SUD === playerId) playerRole = 'SUD';
    else if (room.players.NORD === playerId) playerRole = 'NORD';
    
    room.gameState.chat.push({
        player: playerRole,
        message: message.substring(0, 200),
        timestamp: new Date().toISOString()
    });
    
    broadcastToRoom(req.params.id);
    res.json({ ok: true });
});

/* §17 ROUTE POST /rooms/:id/reset */
app.post('/rooms/:id/reset', (req, res) => {
    const room = rooms.get(req.params.id);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    
    room.gameState = {
        board: Array(NUM_CELLS).fill(SEEDS_PER_CELL),
        scores: { SUD: 0, NORD: 0 },
        currentPlayer: 'SUD',
        phase: 'PLAYING',
        lastMove: null,
        moveHistory: [],
        moveCount: 0,
        chat: room.gameState.chat,
        lastActivity: new Date()
    };
    
    broadcastToRoom(req.params.id);
    res.json({ ok: true });
});

/* §18 ROUTE GET /rooms */
app.get('/rooms', (req, res) => {
    const activeRooms = [];
    rooms.forEach((room, id) => {
        activeRooms.push({
            id: id,
            phase: room.gameState.phase,
            players: Object.values(room.names).filter(n => n).length,
            sudName: room.names.SUD
        });
    });
    res.json({ rooms: activeRooms });
});

/* §19 MIDDLEWARE & ERREURS */
app.use((req, res) => res.status(404).json({ error: 'Not Found' }));
app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: 'Internal Server Error' });
});

/* §20 NETTOYAGE */
setInterval(() => {
    const now = new Date();
    rooms.forEach((room, id) => {
        const diff = now - room.gameState.lastActivity;
        if (diff > 2 * 60 * 60 * 1000) {
            rooms.delete(id);
            sseClients.delete(id);
        }
    });
}, 10 * 60 * 1000);

/* §21 DÉMARRAGE */
app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});
