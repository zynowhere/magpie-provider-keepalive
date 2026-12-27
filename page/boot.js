(() => {
  const staticRefresh = document.getElementById("magpie-static-service-refresh");
  if (staticRefresh) {
    window.stop();
    staticRefresh.remove();
  }

  const statusEl = document.getElementById("status");
  const titleEl = document.getElementById("title");
  const staticLink = document.getElementById("static-service-link");

  const labels = (lang) => {
    const isEn = String(lang || "zh").toLowerCase().startsWith("en");
    return isEn
      ? {
          title: "Provider Keepalive",
          connecting: "Connecting to Provider Keepalive service...",
          failed: "Connection failed",
          fallback: "Could not open automatically. Open this address in your browser:",
          copy: "Copy address",
          copied: "Address copied.",
        }
      : {
          title: "供应商保活",
          connecting: "正在连接供应商保活服务…",
          failed: "连接失败",
          fallback: "未能自动打开页面，可复制以下地址到浏览器查看：",
          copy: "复制地址",
          copied: "地址已复制。",
        };
  };

  let text = labels("zh");

  function applyTheme(theme) {
    text = labels(theme?.lang);
    document.title = text.title;
    titleEl.textContent = text.title;
    statusEl.textContent = text.connecting;
  }

  (async () => {
    const theme = await window.magpie?.ready;
    applyTheme(theme);
    window.magpie?.onTheme?.(applyTheme);

    const opts = (await window.magpie?.options?.get?.()) || {};
    document.getElementById("static-fallback").hidden = true;

    let service = window.magpie?.service;
    let localFallback = "";
    if (!service) {
      const port = Number(opts.port ?? staticLink.port ?? 3495);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${port}`);
      }
      service = `http://127.0.0.1:${port}/`;
      localFallback = service;
    }

    const url = new URL(service, location.href);
    url.searchParams.set("uiOrigin", url.origin);
    if (theme) {
      url.searchParams.set("theme", theme.dark ? "dark" : "light");
      if (theme.lang) url.searchParams.set("lang", theme.lang);
    }

    if (localFallback) {
      const showFallback = () => {
        statusEl.textContent = text.fallback;
        const field = document.getElementById("service-url");
        field.value = localFallback;
        field.onclick = () => field.select();
        const copyBtn = document.getElementById("copy-service-url");
        copyBtn.textContent = text.copy;
        copyBtn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(localFallback);
            statusEl.textContent = text.copied;
          } catch {
            field.focus();
            field.select();
          }
        };
        document.getElementById("fallback").hidden = false;
      };

      const retryDelays = [800, 1600, 3000];
      const connect = (attempt) => {
        location.replace(url.href);
        if (attempt < retryDelays.length) {
          setTimeout(() => connect(attempt + 1), retryDelays[attempt]);
        } else {
          setTimeout(showFallback, 3500);
        }
      };
      connect(0);
    } else {
      location.replace(url.href);
    }
  })().catch((err) => {
    statusEl.textContent = `${text.failed}: ${String(err?.message || err)}`;
  });
})();
