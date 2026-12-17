// =====================================================
// LOKALIZEO RAPIDA — app.js (version robuste)
// =====================================================
// • 1 projet Firebase par livreur
// • Carte satellite Google Hybrid (sans clé API)
// • Rayon 100 m + clic manuel + marqueur déplaçable
// • Recherche de quartier (Nominatim + fallback Photon)
// • Cache persistant Firestore (IndexedDB)
// • Dashboard temps réel (onSnapshot)
// =====================================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  addDoc,
  doc,
  deleteDoc,
  updateDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

// =====================================================
// ⚠️ CONFIGURATION FIREBASE — À REMPLACER
// =====================================================
const firebaseConfig = {
  apiKey: "AIzaSyDiRVi0vBb4kzfMOrp5Rdrwxias_92l9ls",
  authDomain: "tsena-527ac.firebaseapp.com",
  projectId: "tsena-527ac",
  storageBucket: "tsena-527ac.firebasestorage.app",
  messagingSenderId: "719498456209",
  appId: "1:719498456209:web:a9b641cf8f1e69c8f7a330",
  measurementId: "G-6Q4KL6CCHB"
};


// =====================================================
// INITIALISATION FIREBASE
// =====================================================
const app  = initializeApp(firebaseConfig);
const auth = getAuth(app);

// Firestore avec cache persistant (évite les relectures complètes)
let db;
try {
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager()
    })
  });
} catch (e) {
  console.warn("Cache persistant indisponible, fallback mémoire :", e);
  db = getFirestore(app);
}

// =====================================================
// CONSTANTES & ÉTAT
// =====================================================
const DEFAULT_LAT = -18.9137; // Antananarivo
const DEFAULT_LNG = 47.5361;
const ACCURACY_RADIUS_M = 100;

let unsubscribeLivraisons = null;

let clientMap      = null;
let clientMarker   = null;
let accuracyCircle = null;
let selectedCoords = null;

let chartInstance = null;

let searchTimer = null;
let searchAbort = null;

// =====================================================
// UTILITAIRES
// =====================================================
function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cleanPhone(tel) {
  return String(tel || "").replace(/[^+\d]/g, "");
}

function showView(id) {
  document.querySelectorAll(".view").forEach(v => v.classList.add("hidden"));
  const el = document.getElementById(id);
  if (el) el.classList.remove("hidden");
  window.scrollTo(0, 0);
}

// =====================================================
// ROUTING
// =====================================================
function route() {
  const h = window.location.hash;

  if (h === "#admin") {
    if (auth.currentUser) {
      loadAdmin();
    } else {
      showView("view-admin-login");
    }
  } else if (h === "#client") {
    showView("view-client");
  } else {
    showView("view-home");
  }
}

window.addEventListener("hashchange", route);
window.addEventListener("load", route);

onAuthStateChanged(auth, () => {
  if (window.location.hash === "#admin") route();
});

// =====================================================
// HOME — BOUTONS
// =====================================================
document.getElementById("btn-client")?.addEventListener("click", () => {
  window.location.hash = "#client";
});

document.getElementById("btn-admin")?.addEventListener("click", () => {
  window.location.hash = "#admin";
});

// Modal À propos
const modalAbout = document.getElementById("modal-about");
document.getElementById("btn-about")?.addEventListener("click", () => {
  modalAbout?.classList.remove("hidden");
});
document.getElementById("btn-close-about")?.addEventListener("click", () => {
  modalAbout?.classList.add("hidden");
});
modalAbout?.addEventListener("click", (e) => {
  if (e.target === modalAbout) modalAbout.classList.add("hidden");
});

// Boutons retour
document.getElementById("btn-back-client")?.addEventListener("click", () => {
  window.location.hash = "";
});
document.getElementById("btn-back-login")?.addEventListener("click", () => {
  window.location.hash = "";
});

// =====================================================
// CLIENT — RECHERCHE (Nominatim + Photon fallback)
// =====================================================
const searchInput   = document.getElementById("map-search-input");
const searchResults = document.getElementById("map-search-results");
const searchClear   = document.getElementById("map-search-clear");

function hideSearchResults() {
  if (!searchResults) return;
  searchResults.classList.add("hidden");
  searchResults.innerHTML = "";
}

function resetSearch() {
  if (searchAbort) {
    try { searchAbort.abort(); } catch (_) {}
    searchAbort = null;
  }
  if (searchInput) searchInput.value = "";
  hideSearchResults();
}

searchInput?.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();

  if (q.length < 3) {
    hideSearchResults();
    return;
  }
  searchTimer = setTimeout(() => runSearch(q), 800);
});

searchInput?.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    hideSearchResults();
    searchInput.blur();
  }
  if (e.key === "Enter") {
    e.preventDefault();
    const first = searchResults?.querySelector(".map-search-item");
    if (first) first.click();
  }
});

searchClear?.addEventListener("click", () => {
  resetSearch();
  searchInput?.focus();
});

async function runSearch(q) {
  if (!searchResults) return;

  if (searchAbort) {
    try { searchAbort.abort(); } catch (_) {}
  }
  searchAbort = new AbortController();

  searchResults.classList.remove("hidden");
  searchResults.innerHTML = `<li class="map-search-info">Recherche en cours…</li>`;

  let results = [];
  let sourceUsed = "";

  // 1) Nominatim (précis, Madagascar)
  try {
    results = await searchNominatim(q, searchAbort.signal);
    sourceUsed = "nominatim";
  } catch (err) {
    if (err.name === "AbortError") return;
    console.warn("Nominatim échoué :", err.message);
  }

  // 2) Fallback Photon
  if (!results.length) {
    try {
      results = await searchPhoton(q, searchAbort.signal);
      sourceUsed = "photon";
    } catch (err) {
      if (err.name === "AbortError") return;
      console.warn("Photon échoué :", err.message);
    }
  }

  if (!results.length) {
    searchResults.innerHTML =
      `<li class="map-search-info">Aucun résultat — réessayez ou cliquez sur la carte.</li>`;
    return;
  }

  searchResults.innerHTML = results.map((r) => `
    <li class="map-search-item"
        data-lat="${r.lat}" data-lon="${r.lon}"
        data-name="${escapeHtml(r.label)}">
      <span class="pin">📍</span>
      <span>${escapeHtml(r.label)}</span>
    </li>
  `).join("");

  console.log(`[search] ${results.length} résultats via ${sourceUsed}`);
}

async function searchNominatim(q, signal) {
  let viewboxParam = "";
  if (clientMap) {
    const b  = clientMap.getBounds();
    const sw = b.getSouthWest();
    const ne = b.getNorthEast();
    viewboxParam = `&viewbox=${sw.lng},${ne.lat},${ne.lng},${sw.lat}&bounded=0`;
  }

  const url =
    "https://nominatim.openstreetmap.org/search" +
    "?format=jsonv2&addressdetails=1&limit=6" +
    "&countrycodes=mg&accept-language=fr,mg" +
    viewboxParam +
    "&q=" + encodeURIComponent(q);

  const res = await fetch(url, {
    headers: {
      "Accept": "application/json",
      "Accept-Language": "fr,mg"
    },
    signal
  });

  if (!res.ok) throw new Error("Nominatim HTTP " + res.status);

  const data = await res.json();
  if (!Array.isArray(data)) return [];

  return data
    .map(r => ({
      lat: parseFloat(r.lat),
      lon: parseFloat(r.lon),
      label: r.display_name || r.name || "Lieu"
    }))
    .filter(r => !isNaN(r.lat) && !isNaN(r.lon));
}

async function searchPhoton(q, signal) {
  let latParam = "", lonParam = "";
  if (clientMap) {
    const c = clientMap.getCenter();
    latParam = `&lat=${c.lat}`;
    lonParam = `&lon=${c.lng}`;
  }

  const url =
    "https://photon.komoot.io/api/?q=" + encodeURIComponent(q) +
    "&limit=6&lang=fr" + latParam + lonParam;

  const res = await fetch(url, {
    headers: { "Accept": "application/json" },
    signal
  });

  if (!res.ok) throw new Error("Photon HTTP " + res.status);

  const data = await res.json();
  const features = data.features || [];

  return features
    .filter(f => {
      const cc = (f.properties?.countrycode || "").toUpperCase();
      return cc === "MG" || cc === "";
    })
    .map(f => {
      const p = f.properties || {};
      const parts = [
        p.name, p.street, p.locality, p.city, p.state, p.country
      ].filter(Boolean);
      const label = [...new Set(parts)].join(", ");
      const [lon, lat] = f.geometry?.coordinates || [null, null];
      return {
        lat: parseFloat(lat),
        lon: parseFloat(lon),
        label: label || "Lieu"
      };
    })
    .filter(r => !isNaN(r.lat) && !isNaN(r.lon));
}

searchResults?.addEventListener("click", (e) => {
  const item = e.target.closest(".map-search-item");
  if (!item || !clientMap) return;

  const lat  = parseFloat(item.dataset.lat);
  const lon  = parseFloat(item.dataset.lon);
  const name = item.dataset.name || "";

  if (isNaN(lat) || isNaN(lon)) return;

  clientMap.setView([lat, lon], 18);
  setMarker({ lat, lng: lon });
  clearAccuracyHint();

  if (searchInput) {
    searchInput.value = name.split(",").slice(0, 2).join(", ").trim();
  }
  hideSearchResults();
  searchInput?.blur();
});

// =====================================================
// CLIENT — CARTE & GÉOLOCALISATION
// =====================================================
document.getElementById("btn-geoloc")?.addEventListener("click", () => {
  const btn = document.getElementById("btn-geoloc");
  if (!btn) return;

  if (!navigator.geolocation) {
    alert("Géolocalisation non supportée. Sélectionnez manuellement sur la carte.");
    showClientMap(DEFAULT_LAT, DEFAULT_LNG, false);
    return;
  }

  btn.textContent = "Localisation en cours...";
  btn.disabled = true;

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      btn.textContent = "📍 Position approximative récupérée";
      showClientMap(pos.coords.latitude, pos.coords.longitude, true);
    },
    (err) => {
      console.warn("Géoloc échouée :", err.message);
      btn.textContent = "📍 Activer la géolocalisation";
      btn.disabled = false;
      alert("Impossible de récupérer la position. Sélectionnez manuellement sur la carte.");
      showClientMap(DEFAULT_LAT, DEFAULT_LNG, false);
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
});

function showClientMap(lat, lng, showAccuracy) {
  resetSearch();

  const container = document.getElementById("client-map-container");
  container?.classList.remove("hidden");

  if (typeof L === "undefined") {
    console.error("Leaflet non chargé.");
    return;
  }

  if (clientMap) {
    try { clientMap.remove(); } catch (_) {}
    clientMap = null;
  }

  clientMap = L.map("client-map").setView([lat, lng], 17);

  // ✅ Tuiles satellite + labels Google (sans clé API)
  L.tileLayer(
    "https://{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}",
    {
      subdomains: ["mt0", "mt1", "mt2", "mt3"],
      maxZoom: 20,
      attribution: "Imagerie © Google"
    }
  ).addTo(clientMap);

  // Cercle de précision ~100 m
  if (accuracyCircle) {
    try { accuracyCircle.remove(); } catch (_) {}
    accuracyCircle = null;
  }
  if (showAccuracy) {
    accuracyCircle = L.circle([lat, lng], {
      radius: ACCURACY_RADIUS_M,
      color: "#E53935",
      weight: 2,
      fillColor: "#E53935",
      fillOpacity: 0.15
    }).addTo(clientMap);
  }

  // Marqueur initial (draggable)
  if (clientMarker) {
    try { clientMarker.remove(); } catch (_) {}
  }
  clientMarker = L.marker([lat, lng], { draggable: true }).addTo(clientMap);
  selectedCoords = { lat, lng };
  updateCoordsInfo();

  // Clic manuel
  clientMap.on("click", (e) => {
    setMarker(e.latlng);
    clearAccuracyHint();
    resetSearch();
  });

  // Drag
  clientMarker.on("dragend", (e) => {
    setMarker(e.target.getLatLng());
    clearAccuracyHint();
    resetSearch();
  });

  // Force redraw (utile quand la carte est révélée après coup)
  setTimeout(() => {
    try { clientMap.invalidateSize(); } catch (_) {}
  }, 200);
}

function setMarker(latlng) {
  if (!clientMap) return;

  if (clientMarker) {
    clientMarker.setLatLng(latlng);
  } else {
    clientMarker = L.marker(latlng, { draggable: true }).addTo(clientMap);
    clientMarker.on("dragend", (e) => {
      setMarker(e.target.getLatLng());
      clearAccuracyHint();
      resetSearch();
    });
  }
  selectedCoords = { lat: latlng.lat, lng: latlng.lng };
  updateCoordsInfo();
}

function clearAccuracyHint() {
  if (accuracyCircle) {
    try { accuracyCircle.remove(); } catch (_) {}
    accuracyCircle = null;
  }
}

function updateCoordsInfo() {
  if (!selectedCoords) return;
  const el = document.getElementById("coords-info");
  if (!el) return;
  el.textContent =
    `Toerana voafidy : ${selectedCoords.lat.toFixed(6)}, ${selectedCoords.lng.toFixed(6)}`;
}

// =====================================================
// CLIENT — SOUMISSION
// =====================================================
document.getElementById("client-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();

  const nom       = document.getElementById("nom")?.value.trim() || "";
  const telephone = document.getElementById("telephone")?.value.trim() || "";
  const ora       = document.getElementById("ora")?.value.trim() || "";
  const marika    = document.getElementById("marika")?.value.trim() || "";

  if (!selectedCoords) {
    alert("Veuillez sélectionner votre position sur la carte.");
    return;
  }
  if (nom.length < 2) {
    alert("Veuillez entrer un nom valide.");
    return;
  }
  if (cleanPhone(telephone).length < 7) {
    alert("Veuillez entrer un numéro de téléphone valide.");
    return;
  }
  if (!ora) {
    alert("Veuillez préciser l'heure souhaitée.");
    return;
  }

  const btn = document.getElementById("btn-submit");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Envoi en cours...";
  }

  try {
    await addDoc(collection(db, "livraisons"), {
      nom_complet:   nom,
      telephone:     telephone,
      ora:           ora,
      latitude:      selectedCoords.lat,
      longitude:     selectedCoords.lng,
      marika:        marika,
      entana:        "",
      statut:        "mbola miandry",
      date_creation: serverTimestamp()
    });

    document.getElementById("client-form")?.classList.add("hidden");
    document.getElementById("confirmation")?.classList.remove("hidden");
  } catch (err) {
    console.error("Erreur envoi :", err);
    alert("Erreur lors de l'envoi : " + (err.message || "inconnue"));
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Envoyer";
    }
  }
});

document.getElementById("btn-nouvelle")?.addEventListener("click", () => {
  document.getElementById("client-form")?.reset();
  document.getElementById("client-form")?.classList.remove("hidden");
  document.getElementById("confirmation")?.classList.add("hidden");
  document.getElementById("client-map-container")?.classList.add("hidden");

  const btnSubmit = document.getElementById("btn-submit");
  if (btnSubmit) {
    btnSubmit.disabled = false;
    btnSubmit.textContent = "Envoyer";
  }

  const btnGeo = document.getElementById("btn-geoloc");
  if (btnGeo) {
    btnGeo.textContent = "📍 Activer la géolocalisation";
    btnGeo.disabled = false;
  }

  selectedCoords = null;
  resetSearch();
  clearAccuracyHint();

  if (clientMarker) {
    try { clientMarker.remove(); } catch (_) {}
    clientMarker = null;
  }
  if (clientMap) {
    try { clientMap.remove(); } catch (_) {}
    clientMap = null;
  }
});

// =====================================================
// ADMIN — LOGIN
// =====================================================
document.getElementById("login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();

  const errorEl = document.getElementById("login-error");
  errorEl?.classList.add("hidden");

  const email    = document.getElementById("email")?.value.trim() || "";
  const password = document.getElementById("password")?.value || "";

  const submitBtn = e.target.querySelector("button[type=submit]");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Connexion...";
  }

  try {
    await signInWithEmailAndPassword(auth, email, password);
    // onAuthStateChanged → route() → loadAdmin()
  } catch (err) {
    const messages = {
      "auth/user-not-found":       "Aucun compte avec cet e-mail.",
      "auth/wrong-password":       "Mot de passe incorrect.",
      "auth/invalid-email":        "E-mail invalide.",
      "auth/too-many-requests":    "Trop de tentatives. Réessayez plus tard.",
      "auth/network-request-failed": "Problème réseau. Vérifiez votre connexion.",
      "auth/invalid-credential":   "Identifiants incorrects."
    };
    if (errorEl) {
      errorEl.textContent = messages[err.code] || "Identifiants incorrects.";
      errorEl.classList.remove("hidden");
    }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Se connecter";
    }
  }
});

// =====================================================
// ADMIN — CHARGEMENT
// =====================================================
function loadAdmin() {
  const user = auth.currentUser;
  if (!user) {
    showView("view-admin-login");
    return;
  }

  const adminUser = document.getElementById("admin-user");
  if (adminUser) adminUser.textContent = user.email || "";

  showView("view-admin");
  loadLivraisons();
}

document.getElementById("btn-logout")?.addEventListener("click", async () => {
  if (unsubscribeLivraisons) {
    unsubscribeLivraisons();
    unsubscribeLivraisons = null;
  }
  await signOut(auth);
  window.location.hash = "";
  showView("view-home");
});

// =====================================================
// ADMIN — DONNÉES TEMPS RÉEL
// =====================================================
function loadLivraisons() {
  if (unsubscribeLivraisons) {
    unsubscribeLivraisons();
    unsubscribeLivraisons = null;
  }

  const q = query(
    collection(db, "livraisons"),
    orderBy("date_creation", "desc")
  );

  unsubscribeLivraisons = onSnapshot(
    q,
    (snap) => {
      const livraisons = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      renderTable(livraisons);
      updateDashboard(livraisons);
    },
    (err) => {
      console.error("Snapshot error:", err);
      alert("Erreur de chargement des livraisons : " + err.message);
    }
  );
}

// =====================================================
// ADMIN — TABLE RENDERING
// =====================================================
function renderTable(livraisons) {
  const tbody = document.getElementById("tbody-livraisons");
  if (!tbody) return;

  const focusedEl    = document.activeElement;
  const focusedId    = focusedEl?.dataset?.id || null;
  const focusedClass = focusedEl?.className || null;

  tbody.innerHTML = "";

  if (livraisons.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:24px;color:#888;">Aucune livraison</td></tr>`;
    return;
  }

  livraisons.forEach((l) => {
    const tr = document.createElement("tr");
    const tel    = cleanPhone(l.telephone);
    const gpsUrl = (l.latitude && l.longitude)
      ? `https://www.google.com/maps?q=${l.latitude},${l.longitude}`
      : "#";

    tr.innerHTML = `
      <td>${escapeHtml(l.nom_complet)}</td>
      <td>${l.telephone ? `<a href="tel:${escapeHtml(tel)}">${escapeHtml(l.telephone)}</a>` : "—"}</td>
      <td>${escapeHtml(l.ora)}</td>
      <td>${l.latitude ? `<a href="${gpsUrl}" target="_blank" rel="noopener">📍 GPS</a>` : "—"}</td>
      <td>${escapeHtml(l.marika) || "—"}</td>
      <td>
        <input class="input-entana" data-id="${l.id}"
               value="${escapeHtml(l.entana)}" placeholder="Colis...">
      </td>
      <td>
        <select class="select-statut ${l.statut === "livré" ? "livre" : ""}" data-id="${l.id}">
          <option value="mbola miandry" ${l.statut !== "livré" ? "selected" : ""}>Mbola miandry</option>
          <option value="livré"         ${l.statut === "livré" ? "selected" : ""}>Livré</option>
        </select>
      </td>
      <td><button class="btn-supprimer" data-id="${l.id}">Supprimer</button></td>
    `;
    tbody.appendChild(tr);
  });

  // Restaure le focus si l'admin éditait un champ
  if (focusedId && focusedClass) {
    const cls = focusedClass.split(" ")[0];
    const el  = tbody.querySelector(`.${cls}[data-id="${focusedId}"]`);
    if (el) el.focus();
  }
}

// =====================================================
// ADMIN — ÉVÉNEMENTS TABLE
// =====================================================
document.getElementById("tbody-livraisons")?.addEventListener("change", async (e) => {
  const target = e.target;
  const id = target?.dataset?.id;
  if (!id) return;

  try {
    if (target.classList.contains("select-statut")) {
      await updateDoc(doc(db, "livraisons", id), {
        statut: target.value === "livré" ? "livré" : "mbola miandry",
        date_mise_a_jour: serverTimestamp()
      });
    }
    if (target.classList.contains("input-entana")) {
      await updateDoc(doc(db, "livraisons", id), {
        entana: target.value,
        date_mise_a_jour: serverTimestamp()
      });
    }
  } catch (err) {
    console.error("Erreur update :", err);
    alert("Erreur : " + err.message);
  }
});

document.getElementById("tbody-livraisons")?.addEventListener("click", async (e) => {
  if (!e.target.classList.contains("btn-supprimer")) return;
  const id = e.target.dataset.id;
  if (!id) return;
  if (!confirm("Supprimer cette livraison ? Action irréversible.")) return;

  try {
    await deleteDoc(doc(db, "livraisons", id));
  } catch (err) {
    console.error("Erreur delete :", err);
    alert("Erreur : " + err.message);
  }
});

// =====================================================
// DASHBOARD
// =====================================================
function updateDashboard(livraisons) {
  const livre   = livraisons.filter(l => l.statut === "livré").length;
  const attente = livraisons.length - livre;

  const elLivre   = document.getElementById("stat-livre");
  const elAttente = document.getElementById("stat-attente");
  if (elLivre)   elLivre.textContent   = livre;
  if (elAttente) elAttente.textContent = attente;

  const canvas = document.getElementById("chart");
  if (!canvas || typeof Chart === "undefined") return;

  const ctx = canvas.getContext("2d");

  if (chartInstance) {
    chartInstance.data.datasets[0].data = [livre, attente];
    chartInstance.update();
  } else {
    chartInstance = new Chart(ctx, {
      type: "doughnut",
      data: {
        labels: ["Livré", "Mbola miandry"],
        datasets: [{
          data: [livre, attente],
          backgroundColor: ["#25D366", "#E53935"],
          borderColor: "#ffffff",
          borderWidth: 2
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: "bottom",
            labels: { color: "#1E3A5F", font: { size: 13, weight: "600" } }
          }
        }
      }
    });
  }
}

// =====================================================
// START
// =====================================================
route();