/* ============================================================
   COSTELLAZIONE 3D — sfondo animato Canvas 2D: rete di nodi
   luminosi in uno spazio prospettico. Lo scroll fa avanzare la
   camera fra i nodi (fly-through); i nodi lontani emergono
   dalla nebbia, si avvicinano e sfilano accanto. Impulsi
   viaggiano lungo le connessioni come segnali di una rete
   neurale. Ingresso in semplice dissolvenza. Zero dipendenze.
   Se il canvas non parte o prefers-reduced-motion è attivo,
   resta il fallback CSS (body::before + .orb).
   ============================================================ */
(function () {
    "use strict";

    var mq = window.matchMedia
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    if (mq && mq.matches) return;

    var canvas = document.getElementById("bg-canvas");
    if (!canvas) return;

    var ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;

    var isMobile = (window.matchMedia &&
        window.matchMedia("(pointer: coarse)").matches) ||
        window.innerWidth < 768;

    var dpr = Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2);

    /* ---------------- costanti dello spazio 3D ----------------
       I nodi hanno coordinate mondo (x3, y3, z3). La camera
       guarda lungo +z e avanza di TRAVEL scrollando l'intera
       pagina. La profondità è ciclica: superato un nodo, questo
       si ricicla in fondo, dissolto nella nebbia. */
    var ZMIN   = 0.14;  // piano vicino (i nodi svaniscono qui)
    var RANGE  = 2.2;   // estensione ciclica della profondità
    var TRAVEL = 1.6;   // avanzamento camera su scroll 0..1
    var FOCAL  = 0.68;
    /* estensione del mondo: ricalcolata in resize() in base
       all'aspect ratio, così il campo riempie anche i formati
       verticali (mobile) sopra e sotto il contenuto */
    var XSPREAD = 2.2, YSPREAD = 1.5;
    var COVER_DEPTH = 1.1; /* i nodi fino a questa profondità
                              raggiungono i bordi dello schermo */

    /* ---------------- sprite pre-renderizzati ----------------
       Il glow via shadowBlur è lento: disegniamo una volta un
       gradiente radiale su canvas offscreen e lo stampiamo. */

    function makeGlow(size, stops) {
        var c = document.createElement("canvas");
        c.width = c.height = size;
        var g = c.getContext("2d");
        var grad = g.createRadialGradient(
            size / 2, size / 2, 0, size / 2, size / 2, size / 2);
        for (var i = 0; i < stops.length; i++) {
            grad.addColorStop(stops[i][0], stops[i][1]);
        }
        g.fillStyle = grad;
        g.fillRect(0, 0, size, size);
        return c;
    }

    var nodeGlow = makeGlow(64, [
        [0,    "rgba(150, 175, 255, 0.85)"],
        [0.25, "rgba(58, 92, 255, 0.35)"],
        [1,    "rgba(58, 92, 255, 0)"]
    ]);
    var pulseGlow = makeGlow(48, [
        [0,    "rgba(235, 240, 255, 1)"],
        [0.3,  "rgba(140, 165, 255, 0.5)"],
        [1,    "rgba(140, 165, 255, 0)"]
    ]);
    var blobGlow = makeGlow(256, [
        [0,   "rgba(58, 92, 255, 0.16)"],
        [0.6, "rgba(40, 65, 200, 0.07)"],
        [1,   "rgba(40, 65, 200, 0)"]
    ]);

    /* ---------------- stato ---------------- */

    var W = 0, H = 0;           // dimensioni in px CSS
    var nodes = [], stars = [], blobs = [], pulses = [];
    var visible = [];           // nodi proiettati e sullo schermo
    var linkDist = 150;
    var maxPulses = isMobile ? 25 : 50;

    var mouseTX = 0, mouseTY = 0, mouseX = 0, mouseY = 0;
    var mouseSeen = false;
    var lastPointerMove = -1e9;
    var scrollS = 0;
    var timeAcc = 0, lastNow = 0;
    var introStart = -1, intro = 0;
    var spawnAcc = 0;
    var firstDrawDone = false;
    var rafId = 0, running = false, dead = false;

    /* degrade adattivo: media frame 60-180, ratchet singolo */
    var frameCount = 0, frameTimeSum = 0, degraded = false;

    function rand(a, b) { return a + Math.random() * (b - a); }

    function resize() {
        var w = canvas.clientWidth, h = canvas.clientHeight;
        if (!w || !h) return;
        /* su mobile ignora i resize di sola altezza (barra URL) */
        if (isMobile && W > 0 && w === W && Math.abs(h - H) < 140) return;
        if (w === W && h === H && canvas.width === Math.round(w * dpr)) return;
        var i;
        if (W > 0) {
            var kx = w / W, ky = h / H;
            for (i = 0; i < stars.length; i++) { stars[i].x *= kx; stars[i].y *= ky; }
            for (i = 0; i < blobs.length; i++) { blobs[i].x *= kx; blobs[i].y *= ky; }
        }
        W = w; H = h;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        linkDist = Math.max(110, Math.min(195, Math.min(W, H) * 0.23));

        /* mondo proporzionale all'aspect ratio dello schermo */
        var mind = Math.min(W, H);
        var newXS = Math.max(1.4, (W / mind) * COVER_DEPTH / FOCAL);
        var newYS = Math.max(1.4, (H / mind) * COVER_DEPTH / FOCAL);
        for (i = 0; i < nodes.length; i++) {
            nodes[i].x3 *= newXS / XSPREAD;
            nodes[i].y3 *= newYS / YSPREAD;
        }
        XSPREAD = newXS;
        YSPREAD = newYS;
        if (!mouseSeen) { mouseTX = mouseX = W * 0.5; mouseTY = mouseY = H * 0.42; }
    }

    function build() {
        /* densità per unità² di mondo, così lo schermo resta
           pieno allo stesso modo su ogni aspect ratio */
        var density = isMobile ? 9 : 15.5;
        var nNodes = Math.round(4 * XSPREAD * YSPREAD * density);
        nNodes = Math.max(isMobile ? 80 : 110, Math.min(isMobile ? 200 : 300, nNodes));
        var nStars = Math.round(nNodes * 1.8);
        var i;

        nodes = [];
        for (i = 0; i < nNodes; i++) {
            nodes.push({
                x3: rand(-XSPREAD, XSPREAD),
                y3: rand(-YSPREAD, YSPREAD),
                z3: ZMIN + Math.random() * RANGE,
                vx: rand(-0.02, 0.02), vy: rand(-0.02, 0.02),
                tw: rand(0, 6.28), tws: rand(0.5, 1.6),
                x: 0, y: 0, r: 0, a: 0, vis: false, boost: 0
            });
        }

        /* stelle di fondo: 2D, parallasse leggera (sono "lontanissime") */
        stars = [];
        for (i = 0; i < nStars; i++) {
            stars.push({
                x: rand(0, W), y: rand(0, H), z: rand(0.2, 1),
                r: rand(0.5, 1.5), a: rand(0.3, 0.85),
                tw: rand(0, 6.28), tws: rand(0.3, 1.2)
            });
        }

        blobs = [];
        for (i = 0; i < 3; i++) {
            blobs.push({
                x: rand(W * 0.1, W * 0.9), y: rand(H * 0.1, H * 0.9),
                r: rand(Math.min(W, H) * 0.4, Math.min(W, H) * 0.75),
                ph: rand(0, 6.28)
            });
        }
        pulses = [];
    }

    function scrollProgress() {
        var max = document.documentElement.scrollHeight - window.innerHeight;
        if (max <= 0) return 0;
        var s = window.scrollY / max;
        return s < 0 ? 0 : (s > 1 ? 1 : s);
    }

    /* wrap in [-m, size+m) così gli elementi rientrano dal lato opposto */
    function wrap(v, size, m) {
        var range = size + 2 * m;
        v = (v + m) % range;
        if (v < 0) v += range;
        return v - m;
    }

    /* profondità relativa alla camera, ciclica in [ZMIN, ZMIN+RANGE) */
    function relDepth(z3, camZ) {
        var r = (z3 - camZ - ZMIN) % RANGE;
        if (r < 0) r += RANGE;
        return r + ZMIN;
    }

    function neighborOf(n) {
        var cands = [];
        for (var i = 0; i < visible.length; i++) {
            var o = visible[i];
            if (o === n) continue;
            var dx = o.x - n.x, dy = o.y - n.y;
            if (dx * dx + dy * dy < linkDist * linkDist) cands.push(o);
        }
        return cands.length
            ? cands[(Math.random() * cands.length) | 0]
            : null;
    }

    function spawnPulse(from, depth) {
        if (!from || pulses.length >= maxPulses) return;
        var to = neighborOf(from);
        if (!to) return;
        pulses.push({ a: from, b: to, t: 0, depth: depth || 0 });
    }

    /* ---------------- frame ---------------- */

    function frame(now) {
        rafId = requestAnimationFrame(frame);

        var dt = lastNow ? (now - lastNow) / 1000 : 0.016;
        lastNow = now;
        if (dt < 0) dt = 0;
        if (dt > 0.05) dt = 0.05;
        timeAcc += dt;

        /* ingresso: semplice dissolvenza in trasparenza */
        if (introStart < 0) introStart = now;
        var it = (now - introStart) / 2000;
        if (it >= 1) { intro = 1; }
        else { var inv = 1 - it; intro = 1 - inv * inv; }

        resize();

        var k = 1 - Math.pow(0.002, dt);
        mouseX += (mouseTX - mouseX) * k;
        mouseY += (mouseTY - mouseY) * k;
        scrollS += (scrollProgress() - scrollS) * k;

        var i, j, n, o;
        var cx = W * 0.5, cy = H * 0.5;
        var B = Math.min(W, H) * 0.5;
        var camZ = scrollS * TRAVEL;

        /* --- proiezione prospettica dei nodi --- */
        visible.length = 0;
        for (i = 0; i < nodes.length; i++) {
            n = nodes[i];
            n.x3 += n.vx * dt;
            if (n.x3 > XSPREAD) { n.x3 = -XSPREAD; }
            else if (n.x3 < -XSPREAD) { n.x3 = XSPREAD; }
            n.y3 += n.vy * dt;
            if (n.y3 > YSPREAD) { n.y3 = -YSPREAD; }
            else if (n.y3 < -YSPREAD) { n.y3 = YSPREAD; }

            var rel = relDepth(n.z3, camZ);
            var sc = FOCAL / rel;               // fattore prospettico
            n.x = cx + n.x3 * sc * B;
            n.y = cy + n.y3 * sc * B;
            n.r = Math.min(5, Math.max(0.6, 1.3 * sc));
            /* nebbia: dissolve vicino al piano camera e in lontananza */
            var aNear = Math.min(1, (rel - ZMIN) / 0.18);
            var aFar  = Math.min(1, Math.max(0, (ZMIN + RANGE - rel) / 1.2));
            n.a = aNear * aNear * aFar;
            n.vis = n.a > 0.03 &&
                n.x > -60 && n.x < W + 60 && n.y > -60 && n.y < H + 60;
            if (n.vis) visible.push(n);
            if (n.boost > 0) n.boost -= dt * 1.5;
        }

        /* --- sfondo --- */
        ctx.fillStyle = "#060a14";
        ctx.fillRect(0, 0, W, H);

        /* nebulose soffuse in drift lento */
        for (i = 0; i < blobs.length; i++) {
            o = blobs[i];
            var bx = o.x + Math.sin(timeAcc * 0.05 + o.ph) * 40;
            var by = wrap(o.y - scrollS * H * 0.1, H, o.r) +
                     Math.cos(timeAcc * 0.04 + o.ph) * 30;
            ctx.globalAlpha = intro;
            ctx.drawImage(blobGlow, bx - o.r, by - o.r, o.r * 2, o.r * 2);
        }

        /* --- stelle di fondo (twinkle + parallasse leggera) --- */
        ctx.fillStyle = "#bcd";
        for (i = 0; i < stars.length; i++) {
            o = stars[i];
            var sy = wrap(o.y - scrollS * H * 0.08 * o.z, H, 10);
            var a = o.a * (0.55 + 0.45 * Math.sin(timeAcc * o.tws + o.tw));
            ctx.globalAlpha = a * intro;
            ctx.fillRect(o.x, sy, o.r, o.r);
        }

        /* --- connessioni fra nodi visibili vicini --- */
        var maxD2 = linkDist * linkDist;
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgb(96, 130, 255)";
        for (i = 0; i < visible.length; i++) {
            n = visible[i];
            for (j = i + 1; j < visible.length; j++) {
                o = visible[j];
                var dx = o.x - n.x, dy = o.y - n.y;
                var d2 = dx * dx + dy * dy;
                if (d2 > maxD2) continue;
                var t = 1 - Math.sqrt(d2) / linkDist;
                ctx.globalAlpha = t * 0.6 * intro * n.a * o.a;
                ctx.beginPath();
                ctx.moveTo(n.x, n.y);
                ctx.lineTo(o.x, o.y);
                ctx.stroke();
            }
        }

        /* --- connessioni verso il mouse: la rete "si protende".
           Solo se il puntatore esiste ed è attivo di recente,
           altrimenti l'attrazione ammassa i nodi in un punto. --- */
        var mr = isMobile ? 150 : 210;
        var mouseActive = mouseSeen && (now - lastPointerMove) < 3000;
        ctx.strokeStyle = "rgb(130, 155, 255)";
        for (i = 0; mouseActive && i < visible.length; i++) {
            n = visible[i];
            var mdx = mouseX - n.x, mdy = mouseY - n.y;
            var md2 = mdx * mdx + mdy * mdy;
            if (md2 > mr * mr) continue;
            var md = Math.sqrt(md2) || 1;
            var mt = 1 - md / mr;
            ctx.globalAlpha = mt * 0.5 * intro * n.a;
            ctx.beginPath();
            ctx.moveTo(n.x, n.y);
            ctx.lineTo(mouseX, mouseY);
            ctx.stroke();
            /* niente attrazione: sposterebbe i nodi in modo permanente
               e la costellazione si ammasserebbe sul cursore */
            n.boost = Math.max(n.boost, mt);
        }

        /* --- impulsi neurali lungo le connessioni --- */
        var activity = 0.7 + 1.1 * scrollS +
            ((now - lastPointerMove) < 2000 ? 0.6 : 0);
        if (intro > 0.9 && visible.length) {
            spawnAcc += dt * activity;
            if (spawnAcc > 0.2) {
                spawnAcc = 0;
                spawnPulse(visible[(Math.random() * visible.length) | 0], 0);
            }
        }
        for (i = pulses.length - 1; i >= 0; i--) {
            var p = pulses[i];
            /* i capi sono usciti di scena o si sono allontanati: muore */
            if (!p.a.vis || !p.b.vis) { pulses.splice(i, 1); continue; }
            var pdx = p.b.x - p.a.x, pdy = p.b.y - p.a.y;
            var pd2 = pdx * pdx + pdy * pdy;
            if (pd2 > maxD2 * 2) { pulses.splice(i, 1); continue; }
            p.t += dt * 2.2;
            if (p.t >= 1) {
                p.b.boost = 1;
                if (p.depth < 4 && Math.random() < 0.65) {
                    spawnPulse(p.b, p.depth + 1);
                }
                pulses.splice(i, 1);
                continue;
            }
            var qx = p.a.x + pdx * p.t, qy = p.a.y + pdy * p.t;
            /* scia dietro l'impulso */
            ctx.globalAlpha = 0.6 * intro * Math.min(p.a.a, p.b.a);
            ctx.strokeStyle = "rgb(170, 190, 255)";
            ctx.beginPath();
            ctx.moveTo(p.a.x + pdx * Math.max(0, p.t - 0.25),
                       p.a.y + pdy * Math.max(0, p.t - 0.25));
            ctx.lineTo(qx, qy);
            ctx.stroke();
            ctx.globalAlpha = intro * Math.min(p.a.a, p.b.a);
            ctx.drawImage(pulseGlow, qx - 7, qy - 7, 14, 14);
        }

        /* --- nodi --- */
        for (i = 0; i < visible.length; i++) {
            n = visible[i];
            var twk = 0.75 + 0.25 * Math.sin(timeAcc * n.tws + n.tw);
            var glow = n.r * 18 * (1 + n.boost * 0.8);
            ctx.globalAlpha = (0.75 + 0.25 * n.boost) * twk * intro * n.a;
            ctx.drawImage(nodeGlow,
                n.x - glow / 2, n.y - glow / 2, glow, glow);
            ctx.globalAlpha = (0.85 + 0.15 * n.boost) * twk * intro * n.a;
            ctx.fillStyle = n.boost > 0.3 ? "#e6ecff" : "#aabdff";
            ctx.beginPath();
            ctx.arc(n.x, n.y, n.r + n.boost * 0.7, 0, 6.2832);
            ctx.fill();
        }
        ctx.globalAlpha = 1;

        if (!firstDrawDone) {
            firstDrawDone = true;
            /* rivela solo DOPO il primo frame: mai canvas nero */
            document.documentElement.classList.add("bgfx-on");
            requestAnimationFrame(function () {
                canvas.classList.add("is-ready");
            });
        }

        if (!degraded) {
            frameCount++;
            if (frameCount > 60 && frameCount <= 180) {
                frameTimeSum += dt;
                if (frameCount === 180 && (frameTimeSum / 120) > 0.022) {
                    degraded = true;
                    nodes.length = Math.round(nodes.length * 0.7);
                    stars.length = Math.round(stars.length * 0.6);
                }
            }
        }
    }

    /* ---------------- ciclo di vita ---------------- */

    function start() {
        if (running || dead) return;
        running = true;
        lastNow = 0;
        rafId = requestAnimationFrame(frame);
    }

    function stop() {
        running = false;
        cancelAnimationFrame(rafId);
    }

    /* spegne l'effetto e ripristina il fallback CSS */
    function teardown() {
        if (dead) return;
        dead = true;
        stop();
        canvas.classList.remove("is-ready");
        document.documentElement.classList.remove("bgfx-on");
    }

    window.addEventListener("pointermove", function (e) {
        mouseSeen = true;
        mouseTX = e.clientX;
        mouseTY = e.clientY;
        lastPointerMove = performance.now();
    }, { passive: true });

    document.addEventListener("visibilitychange", function () {
        if (document.hidden) { stop(); } else { start(); }
    });

    if (mq && mq.addEventListener) {
        mq.addEventListener("change", function (e) {
            if (e.matches) teardown();
        });
    }

    resize();
    build();
    start();
})();
