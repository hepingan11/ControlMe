import { findRoute } from "./routes.js";

export function createRouter(context, { importPage = (page) => import(`/pages/${page}.js`) } = {}) {
  const outlet = document.querySelector("#routeOutlet");
  const pages = new Map();
  let currentPage;
  let transition = 0;

  async function loadPage(route) {
    if (!pages.has(route.page)) {
      const pending = (async () => {
        const [response, module] = await Promise.all([
          fetch(`/pages/${route.page}.html`), importPage(route.page),
        ]);
        if (!response.ok) throw new Error("页面加载失败，请重试");
        const root = document.createElement("div");
        root.className = `route-page page-${route.page}`;
        root.innerHTML = await response.text();
        return { root, ...module.createPage(root, context) };
      })();
      pages.set(route.page, pending);
      pending.catch(() => pages.delete(route.page));
    }
    return pages.get(route.page);
  }

  async function render({ focus = false } = {}) {
    const version = ++transition;
    const route = findRoute(location.pathname);
    currentPage?.deactivate?.();
    currentPage = undefined;
    outlet.setAttribute("aria-busy", "true");
    outlet.innerHTML = '<div class="loading-state"><span class="spinner"></span>正在加载页面…</div>';
    document.querySelectorAll(".nav-item").forEach((link) => {
      const active = link.getAttribute("href") === route?.path;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    document.title = `Minecraft AI · ${route?.title ?? "页面不存在"}`;
    document.querySelector("#breadcrumbTitle").textContent = route?.title ?? "页面不存在";
    document.querySelector("#pageTitle").textContent = route?.title ?? "页面不存在";
    document.querySelector("#pageDescription").textContent = route?.description ?? "请通过侧边栏选择页面。";
    document.querySelector("#pageEyebrow").textContent = route?.eyebrow ?? "NOT FOUND";
    try {
      if (!route) throw new Error("页面不存在");
      const page = await loadPage(route);
      if (version !== transition) return;
      currentPage = page;
      outlet.replaceChildren(page.root);
      window.scrollTo(0, 0);
      if (focus) document.querySelector("#pageTitle").focus({ preventScroll: true });
      await context.refreshStatus();
      if (version === transition) await page.refresh?.();
    } catch (error) {
      if (version !== transition) return;
      currentPage = undefined;
      outlet.innerHTML = `<div class="route-error" role="alert"><p>${context.escapeHtml(error.message)}</p><button class="outline-button" id="retryRoute">重新加载</button><a class="text-button" href="/overview" data-route>返回总览 →</a></div>`;
      outlet.querySelector("#retryRoute").addEventListener("click", () => render());
    } finally {
      if (version === transition) outlet.setAttribute("aria-busy", "false");
    }
  }

  async function navigate(pathname, { focusChat = false } = {}) {
    const route = findRoute(pathname);
    if (!route) return;
    if (location.pathname !== route.path) {
      history.pushState(null, "", route.path);
      await render({ focus: true });
    } else if (!currentPage) await render();
    if (focusChat && route.page === "chat") currentPage?.focus?.();
  }

  document.addEventListener("click", (event) => {
    const link = event.target.closest("a[data-route]");
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.target || link.hasAttribute("download")) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin || !findRoute(url.pathname)) return;
    event.preventDefault();
    void navigate(url.pathname);
  });
  window.addEventListener("popstate", () => void render({ focus: true }));
  const initial = findRoute(location.pathname);
  if (initial && location.pathname !== initial.path) history.replaceState(null, "", initial.path + location.search + location.hash);

  return {
    start: render, navigate,
    async refresh({ polling = false } = {}) {
      const page = currentPage;
      await context.refreshStatus();
      if (page && page === currentPage && (!polling || page.poll !== false)) await page.refresh?.();
    },
  };
}
