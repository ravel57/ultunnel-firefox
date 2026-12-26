const api = (typeof browser !== "undefined") ? browser : chrome;

function $(id) {
	return document.getElementById(id);
}

const OFF_VALUE = "__off__";
const DEFAULT_PROFILE_VALUE = "";

function tabsQuery(query) {
	try {
		const res = api.tabs.query(query);
		if (res && typeof res.then === "function") return res;
	} catch (_) {
	}
	return new Promise((resolve) => api.tabs.query(query, resolve));
}

function sendMessage(msg) {
	try {
		const res = api.runtime.sendMessage(msg);
		if (res && typeof res.then === "function") return res;
	} catch (_) {
	}
	return new Promise((resolve) => api.runtime.sendMessage(msg, resolve));
}

async function getActiveTab() {
	const tabs = await tabsQuery({ active: true, currentWindow: true });
	return tabs && tabs[0];
}

function buildPortMap(profileProxies) {
	const map = {};
	for (const entry of profileProxies || []) {
		if (entry?.profile && entry?.port) {
			map[entry.profile] = entry.port;
		}
	}
	return map;
}

document.addEventListener("DOMContentLoaded", async () => {
	const allToggle = $("allToggle");
	const siteToggle = $("siteToggle");
	const allInfo = $("allInfo");
	const siteInfo = $("siteInfo");
	const siteBlock = $("siteBlock");
	const profileRow = $("profileRow");
	const siteProfileSelect = $("siteProfileSelect");
	const hint = $("hint");

	const tab = await getActiveTab();
	const url = tab?.url || "";

	const st = await sendMessage({ type: "getPopupState", url });
	if (!st?.ok) {
		hint.textContent = "Не удалось получить состояние.";
		allToggle.disabled = true;
		siteToggle.disabled = true;
		return;
	}

	const desktopMessages = {
		not_running: "Приложение ULtunnel не запущено — прокси в браузере отключён, сайты открываются напрямую.",
		vpn_off: "VPN в приложении ULtunnel выключен — прокси в браузере отключён, сайты открываются напрямую.",
		socks_off: "В приложении ULtunnel выключен SOCKS5 — прокси в браузере отключён. Включите SOCKS5 в настройках приложения.",
	};
	const desktopStatus = $("desktopStatus");
	const desktopMessage = desktopMessages[st.desktop];
	if (desktopMessage) {
		desktopStatus.textContent = desktopMessage;
		desktopStatus.hidden = false;
	}

	let currentSiteEnabled = !!st.siteEnabled;
	let currentSiteProfile = st.siteProfile || "";
	let currentSitePort = st.sitePort || null;
	let currentProfileProxies = st.profileProxies || [];

	allToggle.checked = !!st.tunnelAll;
	allInfo.textContent = st.selectedProfile
		? `SOCKS5 ${st.target} · ${st.selectedProfile}`
		: `SOCKS5 ${st.target}`;

	function renderSiteInfo() {
		if (!st.host) {
			siteInfo.textContent = "Сайт: неизвестно (about: / moz-extension: и т.п.)";
			return;
		}
		if (!currentSiteEnabled) {
			siteInfo.textContent = `Сайт: ${st.host} (напрямую)`;
			return;
		}
		const profLabel = currentSiteProfile || st.selectedProfile || "активный профиль";
		const portLabel = currentSitePort ? `127.0.0.1:${currentSitePort}` : st.target;
		siteInfo.textContent = `Сайт: ${st.host} → ${profLabel} (${portLabel})`;
	}

	function renderProfileOptions() {
		const profiles = Array.isArray(st.profiles) ? st.profiles : [];
		if (!st.host || profiles.length === 0) {
			profileRow.hidden = true;
			return;
		}
		profileRow.hidden = false;
		const ports = buildPortMap(currentProfileProxies);
		siteProfileSelect.replaceChildren();

		const optOff = document.createElement("option");
		optOff.value = OFF_VALUE;
		optOff.textContent = "Выкл (напрямую)";
		siteProfileSelect.appendChild(optOff);

		const optDefault = document.createElement("option");
		optDefault.value = DEFAULT_PROFILE_VALUE;
		const activePort = st.defaultPort || 5613;
		optDefault.textContent = st.selectedProfile
			? `Активный профиль (${st.selectedProfile} · :${activePort})`
			: `Активный профиль (:${activePort})`;
		siteProfileSelect.appendChild(optDefault);

		for (const name of profiles) {
			if (name === st.selectedProfile) continue;
			const opt = document.createElement("option");
			opt.value = name;
			opt.textContent = ports[name] ? `${name} (:${ports[name]})` : name;
			siteProfileSelect.appendChild(opt);
		}

		if (
			currentSiteEnabled &&
			currentSiteProfile &&
			!profiles.includes(currentSiteProfile)
		) {
			const opt = document.createElement("option");
			opt.value = currentSiteProfile;
			opt.textContent = currentSiteProfile;
			siteProfileSelect.appendChild(opt);
		}

		siteProfileSelect.value = currentSiteEnabled
			? currentSiteProfile || DEFAULT_PROFILE_VALUE
			: OFF_VALUE;
	}

	function refreshUiGlobalMode() {
		if (allToggle.checked) {
			siteBlock.classList.add("disabled");
			hint.textContent = "Глобальный режим: туннелируется весь трафик браузера.";
		} else {
			siteBlock.classList.remove("disabled");
			hint.textContent = "";
		}
	}

	if (!st.host) {
		siteToggle.disabled = true;
		siteProfileSelect.disabled = true;
	}

	siteToggle.checked = currentSiteEnabled;
	renderProfileOptions();
	renderSiteInfo();
	refreshUiGlobalMode();

	async function applySiteChange(enabled, profile) {
		if (!st.host) return;
		const prevEnabled = currentSiteEnabled;
		const prevProfile = currentSiteProfile;

		siteToggle.disabled = true;
		siteProfileSelect.disabled = true;
		hint.textContent = enabled && profile ? "Подключаем профиль…" : "";

		const res = await sendMessage({
			type: "setSiteProfile",
			host: st.host,
			enabled,
			profile,
		});

		siteToggle.disabled = false;
		siteProfileSelect.disabled = false;

		if (!res?.ok) {
			currentSiteEnabled = prevEnabled;
			currentSiteProfile = prevProfile;
			siteToggle.checked = currentSiteEnabled;
			renderProfileOptions();
			renderSiteInfo();
			hint.textContent = res?.error ? `Ошибка: ${res.error}` : "Не удалось обновить профиль сайта.";
			return;
		}

		currentSiteEnabled = !!res.siteEnabled;
		currentSiteProfile = res.siteProfile || "";
		currentSitePort = res.sitePort || null;
		if (Array.isArray(res.profileProxies)) {
			currentProfileProxies = res.profileProxies;
		}
		siteToggle.checked = currentSiteEnabled;
		renderProfileOptions();
		renderSiteInfo();
		hint.textContent = "";
	}

	allToggle.addEventListener("change", async () => {
		const res = await sendMessage({ type: "setTunnelAll", value: allToggle.checked });
		if (!res?.ok) {
			allToggle.checked = !allToggle.checked;
			hint.textContent = "Не удалось переключить режим.";
			return;
		}
		refreshUiGlobalMode();
	});

	siteToggle.addEventListener("change", async () => {
		await applySiteChange(siteToggle.checked, siteToggle.checked ? currentSiteProfile : "");
	});

	siteProfileSelect.addEventListener("change", async () => {
		const val = siteProfileSelect.value;
		if (val === OFF_VALUE) {
			await applySiteChange(false, "");
		} else {
			await applySiteChange(true, val);
		}
	});
});
