const { createTrayManager } = require('../../shared/trayManager');

function createMockElectronDeps() {
  const createdTrays = [];
  let menuBuildCount = 0;

  class MockTray {
    constructor(icon) {
      this.icon = icon;
      this.tooltip = '';
      this.menu = null;
      this.destroyed = false;
      this.handlers = new Map();
      createdTrays.push(this);
    }
    setToolTip(tip) {
      this.tooltip = tip;
    }
    setContextMenu(menu) {
      this.menu = menu;
    }
    setImage(icon) {
      this.icon = icon;
    }
    on(event, fn) {
      this.handlers.set(event, fn);
    }
    emit(event) {
      const fn = this.handlers.get(event);
      if (fn) fn();
    }
    destroy() {
      this.destroyed = true;
    }
    isDestroyed() {
      return this.destroyed;
    }
  }

  const Menu = {
    buildFromTemplate(template) {
      menuBuildCount += 1;
      return { template, id: menuBuildCount };
    },
  };

  const nativeImage = {
    createEmpty: () => ({ isEmpty: () => true, resize: () => ({ isEmpty: () => true }) }),
    createFromDataURL: () => ({ isEmpty: () => false, resize: (opts) => ({ isEmpty: () => false, opts }) }),
  };

  const mainWindow = {
    visible: true,
    minimized: false,
    focused: 0,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    isVisible() {
      return this.visible;
    },
    isMinimized() {
      return this.minimized;
    },
    show() {
      this.visible = true;
    },
    hide() {
      this.visible = false;
    },
    restore() {
      this.minimized = false;
    },
    focus() {
      this.focused += 1;
    },
  };

  return { createdTrays, MockTray, Menu, nativeImage, mainWindow };
}

describe('trayManager lifecycle', () => {
  test('syncTray creates tray when enabled and destroys it when disabled', () => {
    const { createdTrays, MockTray, Menu, nativeImage, mainWindow } = createMockElectronDeps();
    const manager = createTrayManager({
      Tray: MockTray,
      Menu,
      nativeImage,
      getMainWindow: () => mainWindow,
      getBrandingConfig: () => ({ appName: 'Manga App' }),
      resolveNativeIcon: () => ({ isEmpty: () => false, resize: (opts) => ({ isEmpty: () => false, opts }) }),
      onQuit: jest.fn(),
    });

    manager.syncTray(false);
    expect(createdTrays).toHaveLength(0);
    expect(manager.isEnabled()).toBe(false);

    manager.syncTray(true);
    expect(createdTrays).toHaveLength(1);
    expect(createdTrays[0].tooltip).toBe('Manga App');
    expect(createdTrays[0].destroyed).toBe(false);
    expect(manager.isEnabled()).toBe(true);

    manager.syncTray(false);
    expect(createdTrays[0].destroyed).toBe(true);
    expect(manager.isEnabled()).toBe(false);
  });

  test('handleWindowClose hides window when enabled and not quitting, and allows close after markQuitting or tray Quit', () => {
    const { createdTrays, MockTray, Menu, nativeImage, mainWindow } = createMockElectronDeps();
    const onQuit = jest.fn();
    const manager = createTrayManager({
      Tray: MockTray,
      Menu,
      nativeImage,
      getMainWindow: () => mainWindow,
      getBrandingConfig: () => ({ appName: 'Manga App' }),
      resolveNativeIcon: () => ({ isEmpty: () => false, resize: (o) => o }),
      onQuit,
    });

    const evDisabled = { preventDefault: jest.fn() };
    expect(manager.handleWindowClose(evDisabled)).toBe(false);
    expect(evDisabled.preventDefault).not.toHaveBeenCalled();

    manager.syncTray(true);
    const evHidden = { preventDefault: jest.fn() };
    expect(manager.handleWindowClose(evHidden)).toBe(true);
    expect(evHidden.preventDefault).toHaveBeenCalledTimes(1);
    expect(mainWindow.visible).toBe(false);

    // Clicking tray restores and focuses window
    mainWindow.minimized = true;
    createdTrays[0].emit('click');
    expect(mainWindow.visible).toBe(true);
    expect(mainWindow.minimized).toBe(false);
    expect(mainWindow.focused).toBe(1);

    // Quit from tray menu marks quitting and invokes onQuit
    const quitItem = createdTrays[0].menu.template.find((item) => item.id === 'quit');
    expect(quitItem).toBeTruthy();
    quitItem.click();
    expect(onQuit).toHaveBeenCalledTimes(1);

    const evQuitting = { preventDefault: jest.fn() };
    expect(manager.handleWindowClose(evQuitting)).toBe(false);
    expect(evQuitting.preventDefault).not.toHaveBeenCalled();
  });
});
