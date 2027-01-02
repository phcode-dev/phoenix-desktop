/* The project tab strip page. The shell (../project-tabs.js) owns the tabs; this page draws the state it is
   sent and reports what the user does. */
(function () {
    const FOLDER_ICON = '<svg class="ptab-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" ' +
        'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M2 4.2a1.2 1.2 0 0 1 1.2-1.2h2.4l1.3 1.8h4.9A1.2 1.2 0 0 1 13 6v5.8a1.2 1.2 0 0 1-1.2 1.2H3.2' +
        'A1.2 1.2 0 0 1 2 11.8z"/></svg>';
    const DRAG_START_DISTANCE = 4;
    // What the AI of a tab is doing, in the place of the folder icon. It works: three dots, quiet, as it asks
    // nothing of the user. It needs the user ("attention") or is done: a speech bubble, coloured by the state.
    const BUBBLE_ICON = '<svg class="ptab-icon ptab-bubble" viewBox="0 0 16 16" width="15" height="15" ' +
        'fill="currentColor"><path d="M3 1.6h10A2.2 2.2 0 0 1 15.2 3.8v6.4a2.2 2.2 0 0 1-2.2 2.2H7.6l-2.9 2.3' +
        'a.45.45 0 0 1-.73-.35V12.4H3A2.2 2.2 0 0 1 .8 10.2V3.8A2.2 2.2 0 0 1 3 1.6z"/></svg>';
    // The bubble of an AI that needs the user carries a question mark, so that it differs from the bubble of
    // one that is done by more than its colour. The mark is drawn to fill the body of the bubble, centred.
    const QUESTION_BUBBLE_ICON = BUBBLE_ICON.replace('</svg>',
        '<path class="ptab-bubble-mark" d="M6 5.5a2 2 0 1 1 3.1 1.67c-.7.46-1.1.8-1.1 1.6" fill="none" ' +
        'stroke-width="1.45" stroke-linecap="round"/><circle class="ptab-bubble-dot" cx="8" cy="10.4" r=".85"/></svg>');
    // A tab whose page does not respond (an hourglass) or crashed (a warning triangle), see
    // "A tab that hangs or crashed" in ../project-tabs.js.
    const PROBLEM_ICONS = {
        hung: '<svg class="ptab-icon ptab-problem" viewBox="0 0 16 16" width="15" height="15" fill="none" ' +
            'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M4 1.8h8M4 14.2h8M4.8 1.8c0 3.4 3.2 4 3.2 6.2s-3.2 2.8-3.2 6.2M11.2 1.8c0 3.4-3.2 4-3.2 ' +
            '6.2s3.2 2.8 3.2 6.2"/></svg>',
        crashed: '<svg class="ptab-icon ptab-problem" viewBox="0 0 16 16" width="15" height="15" ' +
            'fill="currentColor"><path d="M8 1.3c.5 0 .95.27 1.2.7l5.9 10.3c.5.9-.13 2-1.2 2H2.1c-1.07 ' +
            '0-1.7-1.1-1.2-2L6.8 2c.25-.43.7-.7 1.2-.7z"/><path class="ptab-bubble-mark" d="M8 5.6v3.8" ' +
            'stroke-width="1.5" stroke-linecap="round"/><circle class="ptab-bubble-dot" cx="8" cy="11.8" r=".9"/>' +
            '</svg>'
    };
    const AI_ICONS = {
        working: '<span class="ptab-icon ptab-working"></span>',
        attention: QUESTION_BUBBLE_ICON,
        done: BUBBLE_ICON
    };
    // element -> key of its tooltip in state.strings, which the shell sends in the language of Phoenix
    const TOOLTIPS = {
        ".ptab-btn--list": "ALL_TABS",
        ".ptab-btn--add": "NEW_TAB",
        '.caption [data-action="minimize"]': "WINDOW_MINIMIZE",
        '.caption [data-action="maximize"]': "WINDOW_MAXIMIZE",
        '.caption [data-action="close"]': "WINDOW_CLOSE"
    };

    const list = document.querySelector(".ptabs-list");
    const listButton = document.querySelector(".ptab-btn--list");
    const addButton = document.querySelector(".ptab-btn--add");
    const updater = document.querySelector(".upd");
    const updaterLabel = updater.querySelector(".upd-label");
    const updaterBar = updater.querySelector(".upd-bar i");

    let state = { tabs: [] };
    let drag = null;
    let justDragged = false;
    let pendingState = null;

    function updateOverflow() {
        // the list of all tabs is offered only when some tabs are scrolled out of view
        listButton.hidden = list.scrollWidth <= list.clientWidth + 1;
    }

    function showActiveTab() {
        const active = list.querySelector(".ptab--active");
        if (active) {
            active.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
    }

    function render() {
        const body = document.body;
        body.classList.toggle("os-mac", state.platform === "darwin");
        body.classList.toggle("os-win", state.platform === "win32");
        body.classList.toggle("os-linux", state.platform === "linux");
        body.classList.toggle("caption-drawn", state.captionMode === "drawn");
        body.classList.toggle("fs", !!state.fullscreen);
        const strings = state.strings || {};
        Object.keys(TOOLTIPS).forEach(function (selector) {
            const el = document.querySelector(selector);
            if (el && strings[TOOLTIPS[selector]]) {
                el.title = strings[TOOLTIPS[selector]];
            }
        });
        list.textContent = "";
        state.tabs.forEach(function (tab) {
            const el = document.createElement("div");
            const aiIcon = Object.prototype.hasOwnProperty.call(AI_ICONS, tab.ai) ? AI_ICONS[tab.ai] : null;
            const problemIcon = Object.prototype.hasOwnProperty.call(PROBLEM_ICONS, tab.problem)
                ? PROBLEM_ICONS[tab.problem] : null;
            el.className = "ptab" + (tab.active ? " ptab--active" : "") + (tab.dirty ? " ptab--dirty" : "") +
                (problemIcon ? " ptab--" + tab.problem : (aiIcon ? " ptab--ai-" + tab.ai : ""));
            el.dataset.id = tab.id;
            el.title = tab.tooltip || tab.title;
            el.innerHTML = (problemIcon || aiIcon || FOLDER_ICON) + '<span class="ptab-label"></span>' +
                '<button class="ptab-close" tabindex="-1">&times;</button>';
            el.querySelector(".ptab-label").textContent = tab.title;
            list.appendChild(el);
        });
        renderUpdater();
        updateOverflow();
        showActiveTab();
    }

    // The updater: a chip with the state of the app update, or a tab while the updater page is shown here.
    function renderUpdater() {
        const info = state.updater || {};
        updater.hidden = !info.visible;
        updater.className = "upd upd--" + (info.status || "idle") + (info.open ? " upd--open" : "");
        updaterLabel.textContent = info.text || "";
        updater.title = info.text || "";
        updaterBar.style.width = (info.percent || 0) + "%";
        document.body.classList.toggle("upd-open", !!info.open);
        // the window only waits for the install of an update: nothing can be opened or closed in it
        document.body.classList.toggle("closing", !!state.closing);
    }

    window.tabStrip.onState(function (newState) {
        if (drag && drag.moved) {
            // do not rebuild the tabs under the pointer, the order is sent when the drag ends
            pendingState = newState;
            return;
        }
        state = newState;
        render();
    });

    // Reorder: the tab follows the pointer and swaps places with a neighbour when it passes its middle.
    document.addEventListener("pointerdown", function (event) {
        if (event.button !== 0 || event.target.closest("button")) {
            return;
        }
        const tab = event.target.closest(".ptab");
        if (tab) {
            drag = { tab: tab, startX: event.clientX, pointerId: event.pointerId, moved: false };
        }
    });
    document.addEventListener("pointermove", function (event) {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const tab = drag.tab;
        if (!drag.moved) {
            if (Math.abs(event.clientX - drag.startX) < DRAG_START_DISTANCE) {
                return;
            }
            drag.moved = true;
            window.tabStrip.activate(tab.dataset.id);
            tab.setPointerCapture(drag.pointerId);
            tab.classList.add("ptab--dragging");
        }
        for (;;) {
            const centre = tab.offsetLeft + (event.clientX - drag.startX) + tab.offsetWidth / 2;
            const next = tab.nextElementSibling, previous = tab.previousElementSibling, was = tab.offsetLeft;
            let other = null;
            if (next && centre > next.offsetLeft + next.offsetWidth / 2) {
                other = next;
            } else if (previous && centre < previous.offsetLeft + previous.offsetWidth / 2) {
                other = previous;
            }
            if (!other) {
                break;
            }
            list.insertBefore(tab, other === next ? next.nextElementSibling : previous);
            drag.startX += tab.offsetLeft - was;
        }
        tab.style.transform = "translateX(" + (event.clientX - drag.startX) + "px)";
    });
    function endDrag(event) {
        if (!drag || event.pointerId !== drag.pointerId) {
            return;
        }
        const ended = drag;
        drag = null;
        if (!ended.moved) {
            return;
        }
        ended.tab.style.transform = "";
        ended.tab.classList.remove("ptab--dragging");
        // the click that follows the pointerup of a drag is not a click on the tab
        justDragged = true;
        setTimeout(function () { justDragged = false; }, 0);
        pendingState = null;
        window.tabStrip.reorder(Array.from(list.children).map(function (el) { return el.dataset.id; }));
    }
    document.addEventListener("pointerup", endDrag);
    document.addEventListener("pointercancel", endDrag);

    document.addEventListener("click", function (event) {
        if (justDragged) {
            return;
        }
        const caption = event.target.closest(".caption span");
        if (caption) {
            window.tabStrip.windowAction(caption.dataset.action);
            return;
        }
        if (event.target.closest(".ptab-btn--add")) {
            window.tabStrip.add();
            return;
        }
        if (event.target.closest(".upd")) {
            const open = updater.classList.contains("upd--open");
            if (event.target.closest(".upd-close")) {
                window.tabStrip.updater("close");
            } else if (!open) {
                window.tabStrip.updater("open");
            }
            return;
        }
        if (event.target.closest(".ptab-btn--list")) {
            const box = listButton.getBoundingClientRect();
            window.tabStrip.showAllTabsMenu({ x: box.left, y: box.bottom });
            return;
        }
        const tab = event.target.closest(".ptab");
        if (!tab) {
            return;
        }
        if (event.target.closest(".ptab-close")) {
            window.tabStrip.close(tab.dataset.id);
        } else {
            window.tabStrip.activate(tab.dataset.id);
        }
    });
    // middle click closes a tab, as in browsers
    document.addEventListener("auxclick", function (event) {
        const tab = event.target.closest(".ptab");
        if (tab && event.button === 1) {
            window.tabStrip.close(tab.dataset.id);
        }
    });
    document.addEventListener("contextmenu", function (event) {
        event.preventDefault();
        const tab = event.target.closest(".ptab");
        if (tab) {
            window.tabStrip.showContextMenu(tab.dataset.id);
        }
    });
    // the mouse wheel scrolls the tabs sideways when they do not fit
    list.addEventListener("wheel", function (event) {
        if (list.scrollWidth > list.clientWidth) {
            list.scrollLeft += event.deltaX || event.deltaY;
            event.preventDefault();
        }
    }, { passive: false });
    function reportSize() {
        window.tabStrip.reportSize(window.innerWidth, window.innerHeight);
    }
    window.addEventListener("resize", reportSize);

    // Files and folders dragged from the OS onto the strip. The shell opens a folder in a new tab, and a file in
    // the tab it is dropped on (the active tab if it is dropped beside the tabs). A tab that the drag stays
    // over for a moment becomes the active one, so that the drop can go on to what the tab shows.
    const DRAG_OVER_TAB_ACTIVATES_AFTER_MS = 500;
    let dragOverTab = null, dragOverTimer = 0;
    function hasFiles(event) {
        return !!event.dataTransfer && Array.prototype.indexOf.call(event.dataTransfer.types, "Files") !== -1;
    }
    // The free area of the strip moves the window, and such an area gets no drag or drop events. So while a
    // drag of files is seen anywhere in the window (here over a tab or a button, or in the page of a tab, which
    // the shell tells) the strip stops being one. It is one again a moment after the last sign of the drag.
    const FILE_DRAG_SEEN_FOR_MS = 3000;
    let fileDragTimer = 0;
    function fileDragEnded() {
        clearTimeout(fileDragTimer);
        fileDragTimer = 0;
        document.querySelector(".ptabs").classList.remove("ptabs--file-drag");
    }
    function fileDragSeen() {
        document.querySelector(".ptabs").classList.add("ptabs--file-drag");
        clearTimeout(fileDragTimer);
        fileDragTimer = setTimeout(fileDragEnded, FILE_DRAG_SEEN_FOR_MS);
    }
    window.tabStrip.onFileDrag(fileDragSeen);
    // The end of a drag is not always told (it can end outside the window). The pointer moving or pressing on
    // the strip is a sure sign that no drag is on: pointer events do not come during one.
    function pointerSeen() {
        if (fileDragTimer) {
            fileDragEnded();
        }
    }
    document.addEventListener("pointermove", pointerSeen, true);
    document.addEventListener("pointerdown", pointerSeen, true);
    document.addEventListener("dragenter", function (event) {
        if (hasFiles(event)) {
            fileDragSeen();
        }
    });
    function dragIsOver(tab) {
        // by id: the tab elements are made again when the state of the strip changes
        const id = tab ? tab.dataset.id : null;
        if (id === dragOverTab) {
            return;
        }
        clearTimeout(dragOverTimer);
        dragOverTab = id;
        if (id) {
            dragOverTimer = setTimeout(function () {
                window.tabStrip.activate(id);
            }, DRAG_OVER_TAB_ACTIVATES_AFTER_MS);
        }
    }
    document.addEventListener("dragover", function (event) {
        if (hasFiles(event)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            fileDragSeen();
            dragIsOver(event.target.closest(".ptab"));
        }
    });
    document.addEventListener("dragleave", function (event) {
        if (!event.relatedTarget) {
            dragIsOver(null);
        }
    });
    document.addEventListener("drop", function (event) {
        if (hasFiles(event)) {
            event.preventDefault();
            dragIsOver(null);
            fileDragEnded();
            const tab = event.target.closest(".ptab");
            const paths = [];
            for (let i = 0; i < event.dataTransfer.files.length; i++) {
                const filePath = window.tabStrip.pathOfFile(event.dataTransfer.files[i]);
                if (filePath) {
                    paths.push(filePath);
                }
            }
            if (paths.length) {
                window.tabStrip.dropPaths(paths, tab ? tab.dataset.id : null);
            }
        }
    });
    reportSize();

    // Chromium works out the drag areas again only when an app-region style changes. After a zoom of the strip
    // (it follows the zoom of Phoenix) the window would still be moved by the areas of the old zoom, so the
    // style is taken off the strip for a frame.
    const strip = document.querySelector(".ptabs");
    let dragAreaRefresh = 0;
    function refreshDragAreas() {
        if (dragAreaRefresh) {
            return;
        }
        strip.style.appRegion = "no-drag";
        dragAreaRefresh = requestAnimationFrame(function () {
            dragAreaRefresh = requestAnimationFrame(function () {
                strip.style.appRegion = "";
                dragAreaRefresh = 0;
            });
        });
    }
    window.addEventListener("resize", refreshDragAreas);

    window.addEventListener("resize", function () {
        updateOverflow();
        showActiveTab();
    });
    addButton.addEventListener("mousedown", function (event) { event.preventDefault(); });
}());
