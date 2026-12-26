// background.js (Firefox WebExtension, MV2)
// Modes:
// 1) tunnelAll=true  => SOCKS5 127.0.0.1:<defaultPort> for ALL traffic (except local/private)
// 2) tunnelAll=false => SOCKS5 per domain (default port 5613 or dedicated per-profile port), otherwise DIRECT
//
// Storage:
// - tunnelAll: boolean
// - domains: string[]                       (rules; match host == rule OR host endsWith "."+rule)
// - domainProfiles: Record<string, string>  (rule -> profileName; absent = active profile)
// - profilePorts: Record<string, number>    (profileName -> local SOCKS5 port from desktop API)

const api = (typeof browser !== "undefined") ? browser : chrome;

const PROXY_HOST = "127.0.0.1";
const DEFAULT_PROXY_PORT = 5613;

// Browser API десктопного приложения ULtunnel (src-tauri/src/browser_api.rs).
// SOCKS5 поднимает только запущенный sing-box с включённым socks5_inbound:
// если прокси оставить включённым без него, браузер теряет интернет.
const DESKTOP_API = "http://127.0.0.1:18491";
const DESKTOP_API_TOKEN = "ultunnel-local-secret";
const DESKTOP_CHECK_TIMEOUT_MS = 1500;
const DESKTOP_APPLY_TIMEOUT_MS = 15000;
const DESKTOP_CHECK_ALARM = "desktop-check";
const DESKTOP_CHECK_PERIOD_MIN = 0.5;

const STORAGE_KEYS = {
	tunnelAll: "tunnelAll",
	domains: "domains",
	domainProfiles: "domainProfiles",
	profilePorts: "profilePorts",
};

function normalizeDomain(d) {
	return String(d || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
}

function stripWww(host) {
	const h = normalizeDomain(host);
	return h.startsWith("www.") ? h.substring(4) : h;
}

function uniqueSorted(arr) {
	return Array.from(new Set(arr)).sort((a, b) => a.localeCompare(b));
}

// Collapse rotating CDN hosts to base domains (YouTube)
function collapseHostnameForRules(hostname) {
	const h = normalizeDomain(hostname);
	if (!h) return "";
	if (h === "googlevideo.com" || h.endsWith(".googlevideo.com")) return "googlevideo.com";
	if (h === "ytimg.com" || h.endsWith(".ytimg.com")) return "ytimg.com";
	if (h === "youtube.com" || h.endsWith(".youtube.com")) return "youtube.com";
	return h;
}

function getHostFromUrl(url) {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return "";
	}
}

function findMatchingRule(host, rules) {
	const h = normalizeDomain(host);
	if (!h) return "";
	let best = "";
	for (const r of rules) {
		const rr = normalizeDomain(r);
		if (!rr) continue;
		if (h === rr || h.endsWith("." + rr)) {
			if (rr.length > best.length) best = rr;
		}
	}
	return best;
}

function presetsForHost(host) {
	const h = normalizeDomain(host);

	// YouTube presets (covers googlevideo/ytimg/etc.)
	if (h === "youtube.com" || h.endsWith(".youtube.com") || h === "youtu.be" || h.endsWith(".youtu.be")) {
		return ["youtube.com", "ytimg.com", "googlevideo.com", "youtubei.googleapis.com", "ggpht.com"];
	}

	// Instagram presets (commonly required)
	if (h === "instagram.com" || h.endsWith(".instagram.com")) {
		return ["instagram.com", "cdninstagram.com", "fbcdn.net", "facebook.com", "graph.facebook.com"];
	}

	return [];
}

function isLocalOrPrivateHost(host) {
	const h = normalizeDomain(host);
	if (!h) return true;

	// plain hostnames (no dots) -> treat as local (intranet)
	if (!h.includes(".")) return true;

	if (h === "localhost" || h.endsWith(".localhost")) return true;

	// IPv6 loopback
	if (h === "::1" || h === "[::1]") return true;

	// IPv4 checks
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (m) {
		const a = Number(m[1]), b = Number(m[2]);
		if ([a, b].some((x) => Number.isNaN(x) || x < 0 || x > 255)) return false;

		if (a === 127) return true;
		if (a === 10) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 169 && b === 254) return true;
	}

	return false;
}

function proxiesToPortMap(profileProxies) {
	const map = {};
	if (!Array.isArray(profileProxies)) return map;
	for (const entry of profileProxies) {
		if (entry?.profile && typeof entry.port === "number" && entry.port > 0) {
			map[entry.profile] = entry.port;
		}
	}
	return map;
}

function sameNumberMap(a, b) {
	const ka = Object.keys(a || {});
	const kb = Object.keys(b || {});
	if (ka.length !== kb.length) return false;
	for (const k of ka) {
		if (a[k] !== b[k]) return false;
	}
	return true;
}

// ---- State cache (fast path for proxy.onRequest) ----
let cachedTunnelAll = false;
let cachedDomains = [];
let cachedDomainProfiles = {};
let cachedProfilePorts = {};

// Статус десктопа:
// - "ready"       — VPN запущен и SOCKS5 включён, прокси применяем;
// - "not_running" — приложение не отвечает;
// - "vpn_off"     — приложение работает, но VPN выключен;
// - "socks_off"   — VPN работает без SOCKS5 inbound;
// - "unknown"     — старая версия приложения без /state или неожиданный ответ.
let desktopInfo = {
	status: "unknown",
	selectedProfile: null,
	defaultSocksPort: DEFAULT_PROXY_PORT,
	profiles: [],
	profileProxies: [],
};
let checkInFlight = null;

function isProxyAllowed(status) {
	return status === "ready" || status === "unknown";
}

function resolvePortForDomain(domain, domainProfiles, profilePorts, defaultPort) {
	const prof = domainProfiles[domain];
	if (prof && typeof profilePorts[prof] === "number" && profilePorts[prof] > 0) {
		return profilePorts[prof];
	}
	return defaultPort;
}

async function loadStateIntoCache() {
	const data = await api.storage.local.get([
		STORAGE_KEYS.tunnelAll,
		STORAGE_KEYS.domains,
		STORAGE_KEYS.domainProfiles,
		STORAGE_KEYS.profilePorts,
	]);
	cachedTunnelAll = !!data[STORAGE_KEYS.tunnelAll];
	const raw = Array.isArray(data[STORAGE_KEYS.domains]) ? data[STORAGE_KEYS.domains] : [];
	cachedDomains = uniqueSorted(raw.map(normalizeDomain).filter(Boolean));
	cachedDomainProfiles =
		data[STORAGE_KEYS.domainProfiles] && typeof data[STORAGE_KEYS.domainProfiles] === "object"
			? data[STORAGE_KEYS.domainProfiles]
			: {};
	cachedProfilePorts =
		data[STORAGE_KEYS.profilePorts] && typeof data[STORAGE_KEYS.profilePorts] === "object"
			? data[STORAGE_KEYS.profilePorts]
			: {};
}

async function ensureDefaults() {
	const data = await api.storage.local.get([
		STORAGE_KEYS.tunnelAll,
		STORAGE_KEYS.domains,
		STORAGE_KEYS.domainProfiles,
	]);
	const patch = {};
	if (typeof data[STORAGE_KEYS.tunnelAll] !== "boolean") patch[STORAGE_KEYS.tunnelAll] = false;
	if (!Array.isArray(data[STORAGE_KEYS.domains])) patch[STORAGE_KEYS.domains] = [];
	if (!data[STORAGE_KEYS.domainProfiles] || typeof data[STORAGE_KEYS.domainProfiles] !== "object") {
		patch[STORAGE_KEYS.domainProfiles] = {};
	}
	if (Object.keys(patch).length) await api.storage.local.set(patch);
}

async function fetchDesktopInfo() {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DESKTOP_CHECK_TIMEOUT_MS);
	try {
		const res = await fetch(`${DESKTOP_API}/state?domain=example.com`, {
			headers: { Authorization: `Bearer ${DESKTOP_API_TOKEN}` },
			cache: "no-store",
			signal: controller.signal,
		});
		if (!res.ok) {
			return { ...desktopInfo, status: "unknown" };
		}
		const body = await res.json();
		const data = body?.data;
		if (!body?.ok || !data) {
			return { ...desktopInfo, status: "unknown" };
		}
		const status = !data.running ? "vpn_off" : !data.socks5Enabled ? "socks_off" : "ready";
		return {
			status,
			selectedProfile: data.selectedProfile || null,
			defaultSocksPort:
				typeof data.defaultSocksPort === "number" && data.defaultSocksPort > 0
					? data.defaultSocksPort
					: DEFAULT_PROXY_PORT,
			profiles: Array.isArray(data.profiles) ? data.profiles : [],
			profileProxies: Array.isArray(data.profileProxies) ? data.profileProxies : [],
		};
	} catch {
		return {
			status: "not_running",
			selectedProfile: null,
			defaultSocksPort: DEFAULT_PROXY_PORT,
			profiles: [],
			profileProxies: [],
		};
	} finally {
		clearTimeout(timer);
	}
}

async function syncDomainProfileWithDesktop(base, targetDomains, enabled, profile) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DESKTOP_APPLY_TIMEOUT_MS);
	try {
		const res = await fetch(`${DESKTOP_API}/domain/profile`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${DESKTOP_API_TOKEN}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				domain: base,
				domains: targetDomains,
				enabled: !!enabled,
				profile: enabled && profile ? profile : null,
			}),
			signal: controller.signal,
		});
		if (!res.ok) return null;
		const body = await res.json();
		if (!body?.ok || !body?.data) return null;
		return body.data;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function refreshDesktopStatus() {
	if (checkInFlight) return checkInFlight;
	checkInFlight = (async () => {
		const prevPorts = proxiesToPortMap(desktopInfo.profileProxies);
		desktopInfo = await fetchDesktopInfo();
		const nextPorts = proxiesToPortMap(desktopInfo.profileProxies);
		if (Object.keys(nextPorts).length > 0 && !sameNumberMap(prevPorts, nextPorts)) {
			cachedProfilePorts = { ...cachedProfilePorts, ...nextPorts };
			await api.storage.local.set({ [STORAGE_KEYS.profilePorts]: nextPorts });
		}
		return desktopInfo;
	})().finally(() => {
		checkInFlight = null;
	});
	return checkInFlight;
}

// ---- Proxy decision for each request ----
function proxyDecisionForUrl(url) {
	const host = getHostFromUrl(url);
	if (!host) return { type: "direct" };

	// Never proxy local/private hosts (including the desktop API on 127.0.0.1:18491)
	if (isLocalOrPrivateHost(host)) return { type: "direct" };

	if (!isProxyAllowed(desktopInfo.status)) {
		return { type: "direct" };
	}

	const defaultPort = desktopInfo.defaultSocksPort || DEFAULT_PROXY_PORT;

	if (cachedTunnelAll) {
		return { type: "socks", host: PROXY_HOST, port: defaultPort, proxyDNS: true };
	}

	const ruleHost = collapseHostnameForRules(stripWww(host));
	const matchedRule = findMatchingRule(ruleHost, cachedDomains);
	if (matchedRule) {
		const livePorts = {
			...cachedProfilePorts,
			...proxiesToPortMap(desktopInfo.profileProxies),
		};
		const port = resolvePortForDomain(matchedRule, cachedDomainProfiles, livePorts, defaultPort);
		return { type: "socks", host: PROXY_HOST, port, proxyDNS: true };
	}

	return { type: "direct" };
}

// Firefox-specific proxy API
if (api.proxy && api.proxy.onRequest && api.proxy.onRequest.addListener) {
	api.proxy.onRequest.addListener(
		(requestInfo) => proxyDecisionForUrl(requestInfo.url),
		{ urls: ["<all_urls>"] }
	);
}

if (api.proxy && api.proxy.onError && api.proxy.onError.addListener) {
	api.proxy.onError.addListener(() => {
		refreshDesktopStatus();
	});
}

function ensureDesktopCheckAlarm() {
	if (api.alarms && api.alarms.create) {
		api.alarms.create(DESKTOP_CHECK_ALARM, { periodInMinutes: DESKTOP_CHECK_PERIOD_MIN });
	}
}

if (api.alarms && api.alarms.onAlarm) {
	api.alarms.onAlarm.addListener((alarm) => {
		if (alarm.name === DESKTOP_CHECK_ALARM) refreshDesktopStatus();
	});
}

// Init on script load (covers addon reload/enable in about:addons)
(async () => {
	await ensureDefaults();
	await loadStateIntoCache();
	ensureDesktopCheckAlarm();
	await refreshDesktopStatus();
})();

api.runtime.onInstalled.addListener(async () => {
	await ensureDefaults();
	await loadStateIntoCache();
	ensureDesktopCheckAlarm();
	await refreshDesktopStatus();
});

api.runtime.onStartup?.addListener(async () => {
	await loadStateIntoCache();
	ensureDesktopCheckAlarm();
	await refreshDesktopStatus();
});

// Keep cache up-to-date
api.storage.onChanged.addListener(async (changes, area) => {
	if (area !== "local") return;
	if (
		changes[STORAGE_KEYS.tunnelAll] ||
		changes[STORAGE_KEYS.domains] ||
		changes[STORAGE_KEYS.domainProfiles] ||
		changes[STORAGE_KEYS.profilePorts]
	) {
		await loadStateIntoCache();
	}
});

async function updateSiteRouting(rawHost, enabled, rawProfile) {
	await loadStateIntoCache();
	if (cachedTunnelAll) return { ok: true, ignored: true };

	const host = normalizeDomain(rawHost || "");
	if (!host) return { ok: false, error: "empty_host" };

	const base = collapseHostnameForRules(stripWww(host));
	const preset = presetsForHost(base);
	const targetDomains = preset.length ? preset : [base];
	const cleanProfile =
		enabled && typeof rawProfile === "string" && rawProfile.trim() ? rawProfile.trim() : "";

	let nextDomains = cachedDomains.slice();
	const nextDomainProfiles = { ...cachedDomainProfiles };

	if (enabled) {
		nextDomains = uniqueSorted(nextDomains.concat(targetDomains).map(normalizeDomain).filter(Boolean));
		for (const d of targetDomains) {
			if (cleanProfile && cleanProfile !== desktopInfo.selectedProfile) {
				nextDomainProfiles[d] = cleanProfile;
			} else {
				delete nextDomainProfiles[d];
			}
		}
	} else {
		const toRemove = new Set([base, ...targetDomains].map(normalizeDomain));
		nextDomains = uniqueSorted(nextDomains.filter((d) => !toRemove.has(normalizeDomain(d))));
		for (const d of toRemove) {
			delete nextDomainProfiles[d];
		}
	}

	const desktopReply = await syncDomainProfileWithDesktop(
		base,
		targetDomains,
		enabled,
		cleanProfile || null,
	);

	let nextProfilePorts = { ...cachedProfilePorts };
	if (desktopReply?.profileProxies) {
		desktopInfo = {
			...desktopInfo,
			status: "ready",
			profileProxies: desktopReply.profileProxies,
		};
		nextProfilePorts = {
			...nextProfilePorts,
			...proxiesToPortMap(desktopReply.profileProxies),
		};
	}

	await api.storage.local.set({
		[STORAGE_KEYS.domains]: nextDomains,
		[STORAGE_KEYS.domainProfiles]: nextDomainProfiles,
		[STORAGE_KEYS.profilePorts]: nextProfilePorts,
	});
	await loadStateIntoCache();
	await refreshDesktopStatus();

	const defaultPort = desktopInfo.defaultSocksPort || DEFAULT_PROXY_PORT;
	const sitePort = enabled
		? resolvePortForDomain(base, nextDomainProfiles, nextProfilePorts, defaultPort)
		: null;

	return {
		ok: true,
		domains: nextDomains,
		siteEnabled: enabled,
		siteRule: base,
		siteProfile: enabled ? nextDomainProfiles[base] || "" : "",
		sitePort,
		profileProxies: desktopInfo.profileProxies,
	};
}

// Messages from popup
api.runtime.onMessage.addListener((msg, _sender) => (async () => {
	try {
		if (!msg?.type) return { ok: false };

		if (msg.type === "getPopupState") {
			await loadStateIntoCache();
			const info = await refreshDesktopStatus();
			const url = String(msg.url || "");
			const host = getHostFromUrl(url);
			const siteRule = collapseHostnameForRules(stripWww(host));
			const matchedRule = findMatchingRule(siteRule, cachedDomains);
			const siteEnabled = !!matchedRule;
			const defaultPort = info.defaultSocksPort || DEFAULT_PROXY_PORT;
			const livePorts = {
				...cachedProfilePorts,
				...proxiesToPortMap(info.profileProxies),
			};
			const siteProfile = siteEnabled ? cachedDomainProfiles[matchedRule] || "" : "";
			const sitePort = siteEnabled
				? resolvePortForDomain(matchedRule, cachedDomainProfiles, livePorts, defaultPort)
				: null;

			return {
				ok: true,
				tunnelAll: cachedTunnelAll,
				host,
				siteRule,
				siteEnabled,
				siteProfile,
				sitePort,
				target: `${PROXY_HOST}:${defaultPort}`,
				defaultPort,
				selectedProfile: info.selectedProfile,
				profiles: info.profiles,
				profileProxies: info.profileProxies,
				desktop: info.status,
			};
		}

		if (msg.type === "setTunnelAll") {
			await api.storage.local.set({ [STORAGE_KEYS.tunnelAll]: !!msg.value });
			await loadStateIntoCache();
			await refreshDesktopStatus();
			return { ok: true };
		}

		if (msg.type === "setSiteEnabled") {
			return await updateSiteRouting(msg.host, !!msg.value, msg.profile || "");
		}

		if (msg.type === "setSiteProfile") {
			return await updateSiteRouting(msg.host, !!msg.enabled, msg.profile || "");
		}

		return { ok: false, error: "unknown_type" };
	} catch (e) {
		return { ok: false, error: String(e?.message || e) };
	}
})());
