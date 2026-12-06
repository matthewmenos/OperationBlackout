import type { CSSProperties, MouseEvent } from 'react';

let gameModule: Promise<typeof import('../game')> | undefined;

const blackoutTitleStyle: CSSProperties = {
  marginTop: -8,
  color: '#ff6b00',
  textShadow: '0 0 20px rgba(255,107,0,0.7)',
};

const multiplayerButtonStyle: CSSProperties = {
  borderColor: 'rgba(0,217,255,0.5)',
  color: '#66e0ff',
};

function openProfile(): void {
  document.getElementById('mainMenu')?.classList.add('hidden');
  document.getElementById('accountMenu')?.classList.remove('hidden');
  window.dispatchEvent(new Event('blackout:profile-open'));
}

function loadGameFromAction(event: MouseEvent<HTMLButtonElement>): void {
  const button = event.currentTarget;
  if (button.dataset.replaying) {
    delete button.dataset.replaying;
    return;
  }

  const buttons = [...document.querySelectorAll<HTMLButtonElement>('.game-action')];
  buttons.forEach((action) => { action.disabled = true; });
  const status = document.getElementById('gameLoadStatus');
  if (status) status.textContent = 'INITIALIZING GAME…';

  gameModule ??= import('../game').catch((error: unknown) => {
    gameModule = undefined;
    throw error;
  });
  void gameModule.then(() => {
    buttons.forEach((action) => { action.disabled = false; });
    if (status) status.textContent = '';
    button.dataset.replaying = 'true';
    button.click();
  }).catch((error: unknown) => {
    buttons.forEach((action) => { action.disabled = false; });
    if (status) status.textContent = 'Unable to load the game. Check your connection and try again.';
    console.error('Unable to initialize the game:', error);
  });
}

export function MainMenu() {
  return (
    <div id="mainMenu" className="menu-screen">
      <div className="menu-content">
        <div className="game-title">OPERATION</div>
        <div className="game-title" style={blackoutTitleStyle}>BLACKOUT</div>
        <div className="game-subtitle">// OPEN-CITY ACTION //</div>
        <div className="menu-eyebrow">EXPLORE · SURVIVE · RECOVER FIELD INTEL</div>
        <div className="menu-divider" />
        <button className="menu-btn game-action" id="btnStart" type="button" onClick={loadGameFromAction}>ENTER THE CITY</button>
        <button className="menu-btn game-action" id="btnMultiplayer" type="button" style={multiplayerButtonStyle} onClick={loadGameFromAction}>
          MULTIPLAYER
        </button>
        <button className="menu-btn" id="btnAccount" type="button" onClick={openProfile}>
          OPERATOR PROFILE &amp; RECORDS
        </button>
        <button className="menu-btn game-action" id="btnSettings" type="button" onClick={loadGameFromAction}>CONTROLS &amp; SETTINGS</button>
        <button className="menu-btn game-action" id="btnControls" type="button" onClick={loadGameFromAction}>BRIEFING</button>
        <p className="menu-eyebrow" id="gameLoadStatus" role="status" aria-live="polite"></p>
        <div className="controls-info" id="controlsInfo" style={{ display: 'none' }}>
          <h3>// DESKTOP CONTROLS //</h3>
          <div><span className="key">W A S D</span> Move (W = forward relative to facing)</div>
          <div><span className="key">SHIFT</span> Sprint &nbsp; <span className="key">CTRL</span> Crouch &nbsp; <span className="key">SPACE</span> Jump</div>
          <div><span className="key">W W</span> Tactical Sprint (double-tap) &nbsp; <span className="key">SHIFT+CTRL</span> while moving = Slide</div>
          <div><span className="key">MOUSE</span> Aim &nbsp; <span className="key">LMB</span> Fire &nbsp; <span className="key">RMB</span> ADS / SCOPE</div>
          <div><span className="key">R</span> Reload &nbsp; <span className="key">1</span> Rifle &nbsp; <span className="key">2</span> Pistol &nbsp; <span className="key">3</span> Shotgun &nbsp; <span className="key">4</span> Sniper</div>
          <div><span className="key">E</span> Enter / exit a parked vehicle &nbsp; <span className="key">W A S D</span> Drive while inside</div>
          <div><span className="key">ESC</span> / <span className="key">P</span> Pause</div>
          <div style={{ color: '#ffce00', marginTop: 8 }}>All keys can be remapped in CONTROLS &amp; SETTINGS</div>
          <h3 style={{ marginTop: 12 }}>// MOBILE CONTROLS //</h3>
          <div>Left side: virtual joystick (drag to move)</div>
          <div>Right side: drag to aim</div>
          <div>FIRE / ADS / JUMP / RELOAD buttons on right</div>
          <div>Weapon select: 1·2·3·4 buttons above joystick</div>
          <h3 style={{ marginTop: 12 }}>// CO-OP / DEATHMATCH //</h3>
          <div style={{ color: '#aaa' }}>Tap MULTIPLAYER → QUICK MATCH to find online lobbies, or HOST/JOIN by 6-char code. Up to 8 operators.</div>
          <h3 style={{ marginTop: 12 }}>// CITY OBJECTIVES //</h3>
          <div style={{ color: '#aaa' }}>Clear each district, locate the glowing field-intel cache, and move deeper into the city. A third-person follow camera keeps your operator in view.</div>
        </div>
      </div>
    </div>
  );
}
