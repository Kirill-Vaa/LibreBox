(() => {
  "use strict";

  if (window.__libreBoxNav) {
    return;
  }

  window.__libreBoxNav = true;

  const MOUNT_CLASS = "libre-box-nav";
  const ANCHOR_SELECTOR = '[data-testid="nav-user"]';
  const BUTTON_CLASS = "inline-flex shrink-0 items-center justify-center h-9 w-9 rounded-lg cursor-pointer transition-colors text-text-secondary hover:bg-surface-hover hover:text-accent-foreground";
  const NAV_LINKS = [
    {
      label: "Browser",
      url: "/browser/",
      iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-globe h-5 w-5" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`,
    },
    {
      label: "Files",
      url: "/files/",
      iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-folder h-5 w-5" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`,
    },
  ];

  const buildButton = (navLink) => {
    const button = document.createElement("a");
    button.href = navLink.url;
    button.target = "_blank";
    button.rel = "noopener noreferrer";
    button.title = navLink.label;
    button.setAttribute("aria-label", navLink.label);
    button.className = BUTTON_CLASS;
    button.innerHTML = navLink.iconSvg;
    return button;
  };

  const buildMount = (isHorizontal) => {
    const mount = document.createElement("div");
    mount.className = MOUNT_CLASS;
    mount.style.display = "flex";
    mount.style.flexDirection = isHorizontal ? "row" : "column";
    mount.style.flexShrink = "0";
    mount.style.alignItems = "center";
    mount.style.gap = isHorizontal ? "0.5rem" : "0.25rem";
    mount.style.marginBottom = isHorizontal ? "0" : "0.25rem";
    mount.append(...NAV_LINKS.map(buildButton));
    return mount;
  };

  const insertMountForAnchor = (anchor) => {
    const railContainer = anchor.closest(".mt-auto");
    if (railContainer) {
      if (!railContainer.querySelector(`:scope > .${MOUNT_CLASS}`)) {
        railContainer.insertBefore(buildMount(false), railContainer.firstChild);
      }
      return;
    }

    const container = anchor.parentElement;
    if (container && !container.querySelector(`:scope > .${MOUNT_CLASS}`)) {
      container.insertBefore(buildMount(true), anchor);
    }
  };

  const insertMounts = () => {
    document.querySelectorAll(ANCHOR_SELECTOR).forEach(insertMountForAnchor);
  };

  let isInsertScheduled = false;
  const scheduleInsert = () => {
    if (isInsertScheduled) {
      return;
    }

    isInsertScheduled = true;
    requestAnimationFrame(() => {
      isInsertScheduled = false;
      insertMounts();
    });
  };

  const observer = new MutationObserver(scheduleInsert);
  observer.observe(document.body, { childList: true, subtree: true });

  insertMounts();
})();