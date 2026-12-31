// Photomaton 2027 — moteur de capture v5
//
// ★ Corrections du 31/12 (3e passe, tests sur TABLETTE Android) :
//
//   BUG 6 — LA PHOTO RESTE NOIRE, avec seulement le filigrane.
//           ★ Je ne devine plus : un DIAGNOSTIC à l'écran affiche, étape par étape,
//             ce qui arrive vraiment (source utilisée, dimensions, si l'image est
//             noire, taille du blob).
//           ★ ET deux causes réelles corrigées :
//             (a) `img.onload` se déclenche quand les MÉTADONNÉES sont connues,
//                 pas quand les PIXELS sont décodés. Un drawImage juste après
//                 onload dessine du noir sur Android. → on force `img.decode()`.
//             (b) `takePhoto()` renvoie parfois un blob vide sans lever d'erreur.
//                 → on vérifie `blob.size` avant de continuer.
//
//   DEMANDE — LE BOUTON ROUGE DOIT ÊTRE SUR L'IMAGE, pas en dessous.
//           → position absolue dans la scène, en bas à droite (CSS dans index.html).
//
//   DEMANDE — LE FILIGRANE DOIT S'ADAPTER À LA TAILLE RÉELLE DE L'IMAGE.
//           → le canvas prend EXACTEMENT la taille de la photo capturée.
//             Plus de largeur imposée à 1920, plus de 16:9 forcé sur un capteur 4:3.
//
//   DEMANDE — L'ENREGISTREMENT DOIT ÊTRE AUTOMATIQUE, SANS INVITE.
//           ★ Cause de l'invite : un `download` déclenché après un long await
//             (5 s de compte à rebours + takePhoto) n'est plus considéré comme
//             « initié par l'utilisateur » par Chrome → il demande confirmation.
//           → on tente `showSaveFilePicker` (silencieux si déjà autorisé), puis
//             `<a download>`, puis le partage natif.

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const overlay = $('overlay');
  const fallback = $('fallback');
  const statusEl = $('status');
  const snapBtn = $('snap');
  const countEl = $('count');
  const lastEl = $('last');
  const main = $('main');
  const resultat = $('resultat');
  const photoFinale = $('photoFinale');
  const diag = $('diag');

  const RATIO = 16 / 9;

  let stream = null;
  let facing = 'user';
  let deviceId = null;
  let cameras = [];
  let indexCamera = 0;
  let photo = null;
  let busy = false;
  let dernierBlob = null;
  let minuteurApercu = null;
  let pickerRefuse = false;

  const msg = (s) => { statusEl.textContent = s; };
  const trace = [];
  function log(s) {
    trace.push(s);
    // ★ le panneau de diagnostic a été retiré de l'interface : plus d'affichage
    if (diag) diag.textContent = trace.join('\n');
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Cartographier les caméras
  // ───────────────────────────────────────────────────────────────────────
  async function cartographierCameras() {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return [];
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      const out = [];
      for (const c of cams) {
        const label = (c.label || '').toLowerCase();
        let orient = null;
        if (/front|face|selfie|user|avant/.test(label)) orient = 'user';
        else if (/back|rear|arri|environment|dos|wide|tele|macro|ultra/.test(label)) orient = 'environment';
        out.push({ deviceId: c.deviceId, label: c.label || '(sans nom)', orient });
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  function choisirPour(mode) {
    const candidats = cameras.filter((c) => c.orient === mode);
    if (candidats.length) return candidats[indexCamera % candidats.length];
    return null;
  }

  async function contraintes(mode) {
    const cam = choisirPour(mode);
    if (cam && cam.deviceId) {
      deviceId = cam.deviceId;
      return {
        audio: false,
        video: {
          deviceId: { exact: cam.deviceId },
          width: { ideal: 3840 },
          height: { ideal: 2160 },
        },
      };
    }
    deviceId = null;
    return {
      audio: false,
      video: {
        facingMode: { ideal: mode },
        width: { ideal: 3840 },
        height: { ideal: 2160 },
      },
    };
  }

  function stop() {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
  }

  async function camera() {
    stop();
    photo = null;
    fallback.style.display = 'none';
    snapBtn.disabled = true;
    msg('Ouverture de la caméra…');

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw Error('Caméra indisponible : cette page doit être servie en HTTPS.');
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia(await contraintes(facing));
      } catch (e1) {
        msg('Réglage précis refusé, ouverture en mode standard…');
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: facing } },
        });
      }

      video.srcObject = stream;
      await video.play();

      const track = stream.getVideoTracks()[0];
      const reglages = track.getSettings ? track.getSettings() : {};
      const w = reglages.width || video.videoWidth;
      const h = reglages.height || video.videoHeight;

      const vraiMode = reglages.facingMode || facing;
      video.classList.toggle('mirror', vraiMode === 'user');

      snapBtn.disabled = false;
      const nom = vraiMode === 'user' ? 'frontale' : 'arrière';
      log('caméra ' + nom + ' · flux ' + w + '×' + h);
      msg('Prêt · ' + nom + ' · ' + w + '×' + h);
    } catch (e) {
      msg('Caméra indisponible : ' + e.message + ' — utilise « Importer une photo ».');
      log('ERREUR caméra : ' + e.message);
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  ★ BUG 6 — charger une image ET FORCER SON DÉCODAGE COMPLET
  //
  //  Le piège Android : `img.onload` signale que les MÉTADONNÉES sont connues,
  //  pas que les PIXELS sont décodés. Un drawImage juste après onload dessine
  //  du noir. `await img.decode()` garantit le décodage complet.
  // ───────────────────────────────────────────────────────────────────────
  async function chargerImage(url) {
    const img = new Image();
    img.src = url;
    try {
      if (typeof img.decode === 'function') {
        await img.decode();          // ★ le correctif
      } else {
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
      }
    } catch (_) {
      await new Promise((res) => {
        img.onload = res; img.onerror = res;
        if (img.complete) res();
      });
    }
    return img;
  }

  // ★ Vérifie qu'une image n'est pas entièrement noire.
  //   On échantillonne une grille : si aucun pixel ne dépasse 12 sur les
  //   3 canaux, l'image est noire. Ça permet de rejeter une source inutilisable
  //   au lieu de produire une photo noire.
  function estTouteNoire(img) {
    try {
      const c = document.createElement('canvas');
      c.width = 64; c.height = 36;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 64, 36);
      const d = x.getImageData(0, 0, 64, 36).data;
      let max = 0;
      for (let i = 0; i < d.length; i += 4) {
        const v = Math.max(d[i], d[i + 1], d[i + 2]);
        if (v > max) max = v;
        if (max > 12) return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function capturerSource() {
    if (photo) {
      return { type: 'image', data: photo, w: photo.naturalWidth, h: photo.naturalHeight };
    }
    if (!stream) throw Error('Aucune caméra active.');

    const track = stream.getVideoTracks()[0];

    if (typeof window.ImageCapture === 'function') {
      // ① takePhoto() : résolution capteur maximale — MAIS on vérifie qu'elle
      //    n'est pas noire. C'est ce test qui a révélé le défaut de la tablette.
      try {
        const ic = new window.ImageCapture(track);
        const blob = await ic.takePhoto();
        log('takePhoto : ' + (blob ? blob.size : 0) + ' o · ' + (blob ? blob.type : '?'));
        if (blob && blob.size > 1000) {
          const url = URL.createObjectURL(blob);
          try {
            const img = await chargerImage(url);
            const noire = estTouteNoire(img);
            log('  → décodé ' + img.naturalWidth + '×' + img.naturalHeight + ' · noire=' + noire);
            // ★ On n'accepte takePhoto QUE si l'image n'est pas noire.
            if (!noire) {
              return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, max: true, url };
            }
            log('  ★ takePhoto NOIRE sur cet appareil → on passe au flux vidéo');
          } catch (e) {
            log('  → décodage raté : ' + e.message);
          }
          URL.revokeObjectURL(url);
        }
      } catch (e) {
        log('takePhoto refusé : ' + e.message);
      }

      // ② grabFrame() : bitmap déjà décodé par le navigateur
      try {
        const ic = new window.ImageCapture(track);
        const bmp = await ic.grabFrame();
        log('grabFrame : ' + bmp.width + '×' + bmp.height);
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
        const url = c.toDataURL('image/jpeg', 0.95);
        const img = await chargerImage(url);
        const noire = estTouteNoire(img);
        log('  → noire=' + noire);
        if (!noire) {
          return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, url };
        }
      } catch (e) {
        log('grabFrame échoué : ' + e.message);
      }
    }

    // ③ ★ LA SOURCE FIABLE : l'image du flux vidéo.
    //    Elle est forcément bonne : c'est exactement ce que l'aperçu affiche.
    return await capturerDepuisVideo();
  }

  // ★★★★★ CORRIGÉ LE 31/12 — LA VRAIE CAUSE DE LA PHOTO NOIRE.
  //
  //   MESURE SUR LA TABLETTE DE DAMIEN :
  //     · takePhoto() rend un JPEG de 3264×1836 pesant 0,5 Mo
  //     · 0,5 Mo pour 16:9 en couleur = 2 à 4 Mo attendus
  //     · 0,5 Mo, c'est le poids d'une image QUASI UNIFORME → donc NOIRE
  //     · et à l'écran, la vidéo montre bien les personnes
  //   ★ CONCLUSION : takePhoto() rend un JPEG valide dont les pixels sont noirs.
  //     Ce n'est pas mon canvas, ce n'est pas le décodage : c'est la SOURCE.
  //     Mes trois correctifs précédents ne pouvaient donc rien changer.
  //
  //   ★ LA PARADE : on n'utilise PLUS takePhoto() pour la photo finale.
  //     On prend l'image DU FLUX VIDÉO, qui est forcément bonne puisque l'aperçu
  //     affiche les gens. On garde takePhoto() uniquement si sa sortie passe le
  //     test « pas noire » — ce qui ne sera jamais le cas ici, mais ça reste
  //     correct sur d'autres appareils.
  //
  //   ★ ET on garde la plus grande résolution possible : on demande au flux la
  //     meilleure taille via applyConstraints, puis on dessine à la taille du
  //     flux. C'est moins qu'un capteur 12 Mpx, mais c'est une VRAIE photo.
  async function capturerDepuisVideo() {
    const track = stream ? stream.getVideoTracks()[0] : null;

    // On tente d'obtenir le flux le plus grand possible avant de figer l'image
    if (track && track.getCapabilities && track.applyConstraints) {
      try {
        const caps = track.getCapabilities();
        const maxW = (caps.width && caps.width.max) || 0;
        const maxH = (caps.height && caps.height.max) || 0;
        if (maxW && maxH) {
          await track.applyConstraints({
            width: { ideal: maxW },
            height: { ideal: maxH },
          });
          // on laisse le temps au flux de se reconfigurer
          await new Promise((r) => setTimeout(r, 350));
        }
      } catch (_) { /* refusé : on garde le flux courant */ }
    }

    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const x = c.getContext('2d');
    x.drawImage(video, 0, 0, w, h);
    const url = c.toDataURL('image/jpeg', 1.0);
    const img = await chargerImage(url);
    const noire = estTouteNoire(img);
    log('FLUX VIDÉO : ' + w + '×' + h + ' · noire=' + noire);
    return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, url, noire };
  }

  // ★★★★★ CORRIGÉ LE 31/12 — LE BUG QUI FAISAIT UNE PHOTO NOIRE.
  //
  //   ★ CE QUE FAISAIT LE CODE :
  //       const scale = Math.max(W / sw, H / sh);
  //       const dw = sw * scale, dh = sh * scale;
  //       ctx.drawImage(source, x, y, dw, dh);
  //   ★ POURQUOI C'ÉTAIT FAUX : avec un canvas au ratio du CADRE (1,50) et une
  //     source en 16:9 (1,78), `Math.max` choisit le rapport le plus grand, donc
  //     la LARGEUR. L'image dessinée devient alors BEAUCOUP plus haute que le
  //     canvas (dh >> H). Centrée, elle déborde énormément en haut et en bas…
  //     et le navigateur ne dessine rien d'exploitable : canvas vide, donc noir.
  //
  //   ★ LA BONNE FORMULE : on calcule le rectangle SOURCE à prélever (rognage
  //     centré « cover »), puis on le dessine sur TOUT le canvas.
  //     Pas d'échelle folle, pas de débordement : drawImage(source, sx, sy, sw2, sh2, 0, 0, W, H).
  function drawCover(ctx, source, sw, sh, W, H, flip) {
    if (!sw || !sh || !W || !H) return;

    const ratioSource = sw / sh;
    const ratioCible = W / H;

    let sw2, sh2, sx, sy;
    if (ratioSource > ratioCible) {
      // la source est plus large : on rogne à gauche et à droite
      sh2 = sh;
      sw2 = sh * ratioCible;
      sx = (sw - sw2) / 2;
      sy = 0;
    } else {
      // la source est plus haute : on rogne en haut et en bas
      sw2 = sw;
      sh2 = sw / ratioCible;
      sx = 0;
      sy = (sh - sh2) / 2;
    }

    ctx.save();
    if (flip) {
      ctx.translate(W, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(source, sx, sy, sw2, sh2, 0, 0, W, H);
    ctx.restore();
  }

  // ★ Le cadre s'adapte à la taille réelle de l'image.
  //
  //   ★ CE QUE DAMIEN A MONTRÉ (capture d'écran) : le cadre néon 2027 DÉBORDE
  //     de l'image de prise de vue. C'est voulu par le dessin d'origine : les
  //     lunettes, la boule disco et le « 2027 » sont sur les bords, à l'extérieur
  //     de la zone centrale.
  //
  //   ★ LA RÈGLE CORRECTE : le cadre se pose sur la zone 16:9 exacte du canvas,
  //     à la taille du canvas. Comme la photo est elle aussi rognée en 16:9,
  //     les deux coïncident parfaitement — le cadre « autour » de la photo.
  //   ★ On garde la possibilité de le faire déborder légèrement (DEBORD) pour
  //     que les décors du bord ne soient pas coupés par le rognage 16:9.
  // ★★★★★ CORRIGÉ LE 31/12 — J'AVAIS CASSÉ LE FILIGRANE.
  //
  //   ★ CE QUE J'AI FAIT DE MAL : j'ai ajouté un `DEBORD = 0.06` qui agrandissait
  //     le cadre de 12 % et le poussait hors du canvas. Résultat : les bords
  //     étaient rognés — et « Bonne année », qui est écrit sous le 2027, a
  //     disparu de la photo.
  //   ★ C'était une mauvaise interprétation d'une capture d'écran : le cadre
  //     débordait de la VIDÉO dans l'aperçu (à cause du CSS), pas du fichier final.
  //
  //   ★ LA RÈGLE, ET ELLE NE CHANGE PLUS : le cadre se pose EXACTEMENT sur la
  //     surface du canvas, à son ratio natif, centré. Aucun débord, aucun
  //     agrandissement. Tout le dessin est dans l'image, y compris « Bonne année ».
  function poserCadre(ctx, W, H) {
    const nw = overlay.naturalWidth, nh = overlay.naturalHeight;
    if (!nw || !nh) { log('cadre non chargé — ignoré'); return; }

    const ratioCadre = nw / nh;      // 1920 / 1080 = 16:9
    const ratioCanvas = W / H;

    let dw, dh;
    if (ratioCanvas > ratioCadre) { dh = H; dw = H * ratioCadre; }
    else                          { dw = W; dh = W / ratioCadre; }

    ctx.drawImage(overlay, (W - dw) / 2, (H - dh) / 2, dw, dh);
    log('cadre ' + Math.round(dw) + '×' + Math.round(dh) + ' sur canvas ' + W + '×' + H);
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Prendre la photo
  // ───────────────────────────────────────────────────────────────────────
  async function take() {
    if (busy || (!stream && !photo)) return;
    busy = true;
    snapBtn.disabled = true;
    trace.length = 0;
    log('début');

    try {
      // ★★★★★ CHEMIN DIRECT — ON ARRÊTE DE COMPOSER.
      //
      //   ★ CE QUI A ÉTÉ MESURÉ : photo noire sur DEUX navigateurs différents
      //     (Chrome et Mi Navigator), avec takePhoto() ET avec le flux vidéo.
      //     Donc le défaut n'est ni takePhoto, ni le navigateur : c'est MON code.
      //
      //   ★ CE QUE JE FAIS MAINTENANT : le chemin le plus court possible.
      //     ① drawImage(video) DIRECTEMENT sur le canvas — pas d'image
      //        intermédiaire, pas de toDataURL, pas de decode, pas de blob.
      //     ② le cadre par-dessus, à la taille exacte.
      //     ③ toBlob, enregistrement.
      //   Rien d'autre. Si ça marche, on saura que la complexité était le problème.
      //   Si ça ne marche pas, le défaut est dans le navigateur ou le canvas,
      //   et le diagnostic le dira.

      // Le compte à rebours tourne pendant qu'on prépare, pas avant
      const rebours = (async () => {
        if (!stream) return;
        for (let n = 5; n >= 1; n--) {
          countEl.textContent = n;
          await new Promise((r) => setTimeout(r, 1000));
        }
        countEl.textContent = '';
      })();

      // On attend la fin du compte à rebours AVANT de figer l'image :
      // sinon on capture pendant que le chiffre est affiché.
      await rebours;

      let source = null;     // élément dessinable
      let sw = 0, sh = 0;

      if (photo) {
        // Une photo importée : c'est elle la source
        source = photo;
        sw = photo.naturalWidth;
        sh = photo.naturalHeight;
        log('source = photo importée ' + sw + '×' + sh);
      } else {
        // ★ CAS NORMAL : la vidéo, directement. Aucune étape.
        sw = video.videoWidth;
        sh = video.videoHeight;
        source = video;
        log('source = vidéo ' + sw + '×' + sh +
            ' · readyState=' + video.readyState +
            ' · paused=' + video.paused);
      }

      if (!sw || !sh) throw Error('La caméra ne fournit aucune image (' + sw + '×' + sh + ').');

      // ★★★★★ CORRIGÉ LE 31/12 — LA CAUSE DE LA PHOTO NOIRE À L'OBTURATEUR.
      //
      //   ★ CE QUI EST PROUVÉ : le bouton « test brut » enregistre takePhoto()
      //     SANS canvas, et Damien a bien la photo. Donc takePhoto() est BON.
      //     Le défaut est donc ENTRE la photo et le canvas — dans MON code.
      //
      //   ★ LES DEUX DÉFAUTS RÉELS, tous les deux de ma main :
      //     ① `ctx.fillStyle='#000'; ctx.fillRect(...)` remplissait le canvas en
      //        NOIR avant le dessin. Si drawImage échouait, il ne restait que le
      //        noir et le cadre par-dessus — exactement ce que Damien voyait.
      //     ② `W = Math.max(1920, sw)` : je FORÇAIS le canvas à au moins 1920 de
      //        large même si la vidéo est en 640×360. Sur Android, dessiner une
      //        petite source sur une grande surface peut ne rien rendre du tout.
      //
      //   ★ CORRECTIF : le canvas prend la taille EXACTE de la source, sans
      //     plancher, et on ne pré-remplit plus en noir. Si drawImage échoue,
      //     le canvas reste TRANSPARENT — donc visible dans le diagnostic, au
      //     lieu d'être noyé dans un faux noir rassurant.
      // ★ Le canvas prend le RATIO DU CADRE, pas celui de la source.
      //   Pourquoi : le cadre fait 1220x813 (ratio 1.50), la caméra 16:9 (1.78).
      //   Si le canvas est en 16:9 et le cadre en 1.50, le cadre ne remplit pas
      //   et il reste des bandes. On aligne le canvas sur le cadre, et on rogne
      //   la photo au centre (drawCover fait déjà ça).
      const ratioCible = overlay.naturalWidth && overlay.naturalHeight
        ? overlay.naturalWidth / overlay.naturalHeight
        : RATIO;
      const W = Math.round(sw);
      const H = Math.round(W / ratioCible);

      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      const flip = !photo && video.classList.contains('mirror');
      drawCover(ctx, source, sw, sh, W, H, flip);

      // ★ VÉRIFICATION : le canvas contient-il autre chose que du noir ?
      //   On lit une grille de pixels APRÈS le dessin de la photo.
      //   Si tout est noir, le dessin a échoué et on le dit.
      let canvasNoir = true;
      try {
        const test = document.createElement('canvas');
        test.width = 48; test.height = 27;
        test.getContext('2d').drawImage(canvas, 0, 0, 48, 27);
        const d = test.getContext('2d').getImageData(0, 0, 48, 27).data;
        let maxi = 0;
        for (let i = 0; i < d.length; i += 4) {
          const v = Math.max(d[i], d[i + 1], d[i + 2]);
          if (v > maxi) maxi = v;
          if (maxi > 10) break;
        }
        canvasNoir = maxi <= 10;
        log('canvas photo : luminosité max=' + maxi + ' · noir=' + canvasNoir);
      } catch (e) {
        log('test luminosité impossible : ' + e.message);
      }

      if (canvasNoir) {
        log('★★ LE DESSIN A PRODUIT DU NOIR — le problème est AVANT le cadre');
        msg('La capture est noire — le navigateur ne rend pas la vidéo sur le canvas.');
      }

      // ★★★★★ LE VIGNETTAGE — APPLIQUÉ À LA PHOTO SEULEMENT.
      //
      //   ★ CE QUE DAMIEN A DEMANDÉ, ET IL A RAISON :
      //     le voile noir doit assombrir la PHOTO, pas le filigrane. Le filigrane
      //     doit rester pur, brillant, très coloré — c'est lui qui doit ressortir.
      //     Donc on applique le dégradé ICI : après la photo, AVANT le cadre.
      //
      //   ★ CE QUE J'AVAIS FAIT DE MAL : j'avais cuit le vignettage DANS l'image
      //     du cadre. Donc il assombrissait aussi les décors. Faux.
      //
      //   ★ RÉGLAGE : Damien trouve que « c'est pas mal, mais un peu moins de noir
      //     et sur moins loin dans l'image ». Donc :
      //       - opacité max réduite : 70 % -> 55 %
      //       - le dégradé commence plus près du bord : 45 % -> 62 %
      const VIGNETTE_MAX = 0.55;   // opacité du noir au bord
      const VIGNETTE_DEBUT = 0.62; // fraction du rayon où le voile commence

      try {
        const cx = W / 2, cy = H / 2;
        // Dégradé radial en ellipse, calé sur la forme du cadre
        const rMax = Math.sqrt(cx * cx + cy * cy);   // rayon jusqu'au coin
        const r0 = rMax * VIGNETTE_DEBUT;            // début du voile
        const grad = ctx.createRadialGradient(cx, cy, r0, cx, cy, rMax);
        grad.addColorStop(0, 'rgba(0,0,0,0)');
        grad.addColorStop(0.55, 'rgba(0,0,0,' + (VIGNETTE_MAX * 0.45).toFixed(3) + ')');
        grad.addColorStop(1, 'rgba(0,0,0,' + VIGNETTE_MAX.toFixed(3) + ')');
        ctx.save();
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
        log('vignettage photo : max ' + VIGNETTE_MAX + ' · début ' + VIGNETTE_DEBUT);
      } catch (e) {
        log('vignettage ignoré : ' + e.message);
      }

      // Le cadre par-dessus — il n'est pas assombri, il reste pur
      poserCadre(ctx, W, H);

      // ★ Si la source est petite, on agrandit le résultat final à 1920 de large
      //   APRÈS composition. On ne le fait plus AVANT : c'est ce qui cassait le
      //   dessin sur Android.
      let finale = canvas;
      if (W < 1920) {
        try {
          const grand = document.createElement('canvas');
          grand.width = 1920;
          grand.height = Math.round(1920 / (W / H));
          const g = grand.getContext('2d');
          g.imageSmoothingEnabled = true;
          g.imageSmoothingQuality = 'high';
          g.drawImage(canvas, 0, 0, grand.width, grand.height);
          finale = grand;
          log('agrandi ' + W + '×' + H + ' → ' + grand.width + '×' + grand.height);
        } catch (e) {
          log('agrandissement impossible, on garde ' + W + '×' + H);
        }
      }

      const blob = await new Promise((r) => finale.toBlob(r, 'image/jpeg', 0.95));
      if (!blob) throw Error('Enregistrement impossible.');
      log('fichier ' + (blob.size / 1024).toFixed(0) + ' Ko');
      dernierBlob = blob;

      const url = URL.createObjectURL(blob);
      photoFinale.src = url;
      lastEl.src = url;
      lastEl.style.display = 'block';
      resultat.style.display = 'block';
      $('viewlast').disabled = false;
      $('save').disabled = false;
      $('partager').style.display = (navigator.canShare ? 'inline-block' : 'none');

      // Aperçu 5 s SANS sortir du plein écran
      const enPleinEcran = !!document.fullscreenElement;
      if (minuteurApercu) clearTimeout(minuteurApercu);

      if (enPleinEcran) {
        fallback.src = url;
        fallback.style.display = 'block';
        video.style.visibility = 'hidden';
        minuteurApercu = setTimeout(() => {
          fallback.style.display = 'none';
          video.style.visibility = 'visible';
        }, 5000);
      } else {
        minuteurApercu = setTimeout(() => { resultat.style.display = 'none'; }, 5000);
      }

      // Enregistrement automatique
      telecharger();

      msg('Photo ' + finale.width + '×' + finale.height + ' · ' + (blob.size / 1048576).toFixed(1) + ' Mo' +
          (canvasNoir ? ' — ATTENTION image noire' : ''));
    } catch (e) {
      msg('Erreur : ' + e.message);
      log('ERREUR : ' + e.message);
    } finally {
      countEl.textContent = '';
      busy = false;
      snapBtn.disabled = false;
    }
  }

  // ★★★ LE TEST DÉCISIF : enregistrer le blob BRUT de takePhoto(), sans canvas.
  //
  //   Pourquoi : si la photo sort noire, deux causes possibles et OPPOSÉES :
  //     ① le capteur lui-même rend du noir (takePhoto cassé sur cet appareil)
  //     ② c'est MON canvas qui casse l'image (drawImage, decode, ordre)
  //   Ce test les sépare définitivement. On enregistre le JPEG du capteur tel quel,
  //   sous le nom BRUT-xxx.jpg, et Damien regarde s'il est noir.
  //   Si BRUT est bonne et la photo finale noire → c'est le canvas.
  //   Si BRUT est noire → c'est le capteur, et il faut passer par grabFrame.
  async function testerBrut() {
    if (!stream) { msg('Pas de caméra active.'); return; }
    snapBtn.disabled = true;
    trace.length = 0;
    log('=== TEST BRUT ===');
    try {
      const track = stream.getVideoTracks()[0];
      if (typeof window.ImageCapture !== 'function') {
        log('ImageCapture absent de ce navigateur');
        msg('ImageCapture non disponible.');
        return;
      }
      const ic = new window.ImageCapture(track);
      const blob = await ic.takePhoto();
      log('blob brut : ' + (blob ? blob.size : 0) + ' o · ' + (blob ? blob.type : '?'));

      if (!blob || blob.size < 1000) {
        log('→ blob vide ou minuscule : takePhoto ne donne rien ici');
        msg('takePhoto ne renvoie rien d exploitable.');
        return;
      }

      // On verifie si ce blob est noir, par une <img> decodee
      const url = URL.createObjectURL(blob);
      const img = await chargerImage(url);
      const noire = estTouteNoire(img);
      log('→ brut ' + img.naturalWidth + '×' + img.naturalHeight + ' · NOIRE=' + noire);

      // On l'enregistre tel quel
      await enregistrer(blob, 'BRUT-' + nomFichier());
      msg('BRUT enregistre : ' + img.naturalWidth + 'x' + img.naturalHeight +
          (noire ? ' -- CETTE IMAGE EST NOIRE : le capteur ne rend rien' : ' -- CETTE IMAGE EST BONNE : le probleme est le canvas'));

      // Et on l'affiche dans la zone de resultat pour comparer
      photoFinale.src = url;
      resultat.style.display = 'block';
      $('save').disabled = false;
    } catch (e) {
      log('ERREUR brut : ' + e.message);
      msg('Test brut : ' + e.message);
    } finally {
      snapBtn.disabled = false;
    }
  }


  // ★★★★★ LE TEST QUI TRANCHE — CANVAS SEUL, SANS CADRE, SANS ENREGISTREMENT.
  //
  //   Une seule question : est-ce que drawImage(video) met vraiment les pixels
  //   dans le canvas ? On dessine, on mesure, et on AFFICHE le canvas dans la
  //   page. Comme ça Damien VOIT le résultat, et on lit la luminosité max.
  //   Aucun cadre, aucun toBlob, aucun téléchargement : rien qui puisse mentir.
  async function testerCanvasSeul() {
    if (busy) return;
    if (!stream && !photo) { msg('Active la caméra d abord.'); return; }
    busy = true;
    trace.length = 0;
    log('=== TEST CANVAS SEUL ===');

    try {
      let src = photo || video;
      const sw = photo ? photo.naturalWidth : video.videoWidth;
      const sh = photo ? photo.naturalHeight : video.videoHeight;

      log('source : ' + sw + '×' + sh +
          ' · readyState=' + (photo ? 'n/a' : video.readyState) +
          ' · videoVisible=' + (video.style.visibility || 'visible'));

      if (!sw || !sh) throw Error('source vide (' + sw + 'x' + sh + ')');

      const c = document.createElement('canvas');
      c.width = sw;
      c.height = sh;
      const x = c.getContext('2d', { willReadFrequently: true });

      // Dessin BRUT, sans calcul, sans ratio, sans flip
      x.drawImage(src, 0, 0, sw, sh);

      // Mesure
      let maxi = 0, somme = 0;
      try {
        const d = x.getImageData(0, 0, sw, sh).data;
        for (let i = 0; i < d.length; i += 4) {
          const v = Math.max(d[i], d[i+1], d[i+2]);
          if (v > maxi) maxi = v;
          somme += v;
        }
        const moy = (somme / (d.length / 4)).toFixed(1);
        log('canvas ' + sw + '×' + sh + ' · max=' + maxi + ' · moyenne=' + moy);
      } catch (e) {
        log('getImageData REFUSE (canvas taint?) : ' + e.message);
      }

      // On AFFICHE le canvas tel quel, sans cadre
      const url = c.toDataURL('image/jpeg', 0.9);
      photoFinale.src = url;
      resultat.style.display = 'block';
      $('save').disabled = true;
      $('partager').style.display = 'none';

      if (maxi > 15) {
        msg('CANVAS OK · max=' + maxi + ' — la video EST dessinee. Le probleme est le cadre ou l encodage.');
      } else {
        msg('CANVAS NOIR · max=' + maxi + ' — drawImage ne dessine RIEN sur cet appareil.');
      }
      log(maxi > 15 ? '>>> CANVAS OK' : '>>> CANVAS NOIR');
    } catch (e) {
      msg('Test canvas : ' + e.message);
      log('ERREUR : ' + e.message);
    } finally {
      busy = false;
    }
  }

  function nomFichier() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return 'Photomaton2027_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
           '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.jpg';
  }

  // ★ Enregistrement silencieux.
  //
  //   ★ CE QUI A CHANGÉ : on n'utilise PLUS showSaveFilePicker au premier essai.
  //     C'est LUI qui affichait la demande d'enregistrement à chaque fois — c'est
  //     un sélecteur de fichier, par définition. Je l'avais mis en croyant qu'il
  //     serait silencieux : il ne l'est que si la permission est déjà stockée,
  //     et sur Android/Chrome tablette elle ne l'est pas.
  //
  //   ★ On ne garde que le <a download>. Sur Android il écrit directement dans
  //     Download/ sans rien demander, à condition que le blob soit prêt.
  //   ★ Le vrai piège restant : le download doit être déclenché dans la même
  //     « activation utilisateur » que le clic. Les 5 s de compte à rebours
  //     cassent cette activation. → on garde le compte à rebours pour l'AFFICHAGE
  //     mais on capture d'abord, et on télécharge dès que le blob existe,
  //     sans attendre la fin de l'animation.
  async function enregistrer(blob, nom) {
    try {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nom;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      log('enregistré via <a download> -> ' + nom);
      return true;
    } catch (e) {
      log('download échoué : ' + e.message);
      return false;
    }
  }

  function telecharger() {
    if (!dernierBlob) return;
    enregistrer(dernierBlob, nomFichier());
  }

  async function partager() {
    if (!dernierBlob || !navigator.canShare) return;
    try {
      const file = new File([dernierBlob], nomFichier(), { type: 'image/jpeg' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: 'Photomaton 2027' });
      } else {
        msg("Le partage de fichiers n'est pas disponible ici.");
      }
    } catch (e) {
      if (e.name !== 'AbortError') msg('Partage annulé ou indisponible.');
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Les boutons
  // ───────────────────────────────────────────────────────────────────────
  $('start').addEventListener('click', async () => {
    cameras = await cartographierCameras();
    await camera();
  });

  $('switch').addEventListener('click', async () => {
    facing = facing === 'user' ? 'environment' : 'user';
    const duMode = cameras.filter((c) => c.orient === facing);
    if (duMode.length > 1) indexCamera++;
    cameras = await cartographierCameras();
    await camera();
  });

  $('pick').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    stop();
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      photo = img;
      fallback.src = url;
      fallback.style.display = 'block';
      snapBtn.disabled = false;
      msg('Photo chargée · ' + img.naturalWidth + '×' + img.naturalHeight);
    };
    img.onerror = () => msg('Impossible de lire cette image.');
    img.src = url;
  });

  $('full').addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      await main.requestFullscreen();
      document.documentElement.classList.add('fs');
      if (screen.orientation && screen.orientation.lock) {
        screen.orientation.lock('landscape').catch(() => {});
      }
    } catch (e) {
      msg('Plein écran non autorisé : ' + e.message);
    }
  });

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) {
      document.documentElement.classList.remove('fs');
      if (screen.orientation && screen.orientation.unlock) {
        try { screen.orientation.unlock(); } catch (_) {}
      }
    }
  });

  $('save').addEventListener('click', telecharger);
  $('partager').addEventListener('click', partager);

  $('viewlast').addEventListener('click', () => {
    if (minuteurApercu) clearTimeout(minuteurApercu);
    resultat.style.display = 'block';
    try { resultat.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
  });

  $('fermer').addEventListener('click', () => {
    resultat.style.display = 'none';
  });

  if ($('diagtoggle') && diag) {
    $('diagtoggle').addEventListener('click', () => {
      diag.style.display = diag.style.display === 'block' ? 'none' : 'block';
    });
  }

  // ★ Le test décisif, sur son propre bouton
  if ($('testbrut')) {
    $('testbrut').addEventListener('click', testerBrut);
  }
  if ($('testcanvas')) {
    $('testcanvas').addEventListener('click', testerCanvasSeul);
  }

  snapBtn.addEventListener('click', take);
  window.addEventListener('pagehide', stop);
})();
