# Chipstack

Online poker with friends. Make a room, share the 4-character code (or the invite link), everyone plays from their own phone. It deals the cards and counts the chips, or turn "Deal cards" off (at creation or in Players) to use it as a chip counter only.

- Deals hole cards, flop, turn and river; auto-picks winners; all-in hands flip face-up and the board runs out automatically
- Rules panel: hand rankings (your current hand highlighted) and the deck of unseen cards
- Rooms with join codes, up to 10 players, rejoin after refresh
- Live pot with chip graphics, bets in front of each player, dealer/SB/BB buttons
- Turn-based betting: fold / check / call / raise (slider, ½ pot, ¾ pot, pot, 2x, all-in)
- Pot odds for whoever is facing a bet, "what opponents need" for your raise size, outs helper (rule of 4 and 2)
- Side pots, split pots, uncalled-bet return, host award screen
- Host tools: blinds, add chips/rebuy, kick, fold a disconnected player, cancel hand

## Run it
    node server.js        # http://localhost:3000  (no npm install needed, Node 18+)

Friends on the same Wi-Fi can use http://YOUR-LAN-IP:3000.

## Put it online (free)
Push this folder to GitHub, then on Render / Railway / Fly.io create a Node web service:
build command: (none), start command: `node server.js`. It reads the PORT env var.
Rooms live in server memory, so a restart clears them (free tiers sleep when idle).
