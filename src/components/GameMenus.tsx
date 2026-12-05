function MultiplayerMenu() {
  return (
    <div id="mpMenu" className="menu-screen hidden">
      <div className="menu-content settings-content">
        <div className="game-title" style={{ fontSize: 'clamp(28px, 5vw, 48px)', letterSpacing: 4 }}>MULTIPLAYER</div>
        <div className="game-subtitle" style={{ marginTop: -4 }}>// CO-OP &middot; DEATHMATCH //</div>
        <div className="menu-divider" />

        <div id="mpLanding">
          <div className="settings-hint">Up to 8 operators per match. Choose mode in the lobby.</div>
          <div className="mp-cards">
            <button className="mp-card" id="mpQuickBtn" type="button">
              <div className="mp-card-icon">⚡</div>
              <div className="mp-card-title">QUICK MATCH</div>
              <div className="mp-card-sub">Browse open lobbies online</div>
            </button>
            <button className="mp-card" id="mpHostBtn" type="button">
              <div className="mp-card-icon">▲</div>
              <div className="mp-card-title">HOST SQUAD</div>
              <div className="mp-card-sub">Create a lobby and share the code</div>
            </button>
            <button className="mp-card" id="mpJoinBtn" type="button">
              <div className="mp-card-icon">▶</div>
              <div className="mp-card-title">JOIN BY CODE</div>
              <div className="mp-card-sub">Enter a 6-character squad code</div>
            </button>
          </div>
          <div style={{ marginTop: 18 }}>
            <button className="menu-btn" id="mpBackBtn" type="button">BACK</button>
          </div>
        </div>

        <div id="mpQuickMatch" className="hidden">
          <div className="settings-hint">Online lobbies — tap to join. Refreshes every few seconds.</div>
          <div className="mp-quick-list" id="mpQuickList" />
          <div style={{ marginTop: 14, display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button className="menu-btn-small" id="mpQuickRefresh" type="button">REFRESH</button>
            <button className="menu-btn-small" id="mpQuickBack" type="button">BACK</button>
          </div>
        </div>

        <div id="mpHostLobby" className="hidden">
          <div className="settings-hint">Share this code with your squad. Game starts when you deploy.</div>
          <div className="mp-code-box">
            <div className="mp-code-label">SQUAD CODE</div>
            <div className="mp-code" id="mpHostCode">------</div>
            <button className="mp-copy-btn" id="mpCopyCode" type="button">COPY</button>
          </div>

          <div className="mp-mode-picker">
            <div className="mp-mode-label">GAME MODE</div>
            <div className="mp-mode-tabs">
              <button className="mp-mode-tab active" data-mode="coop" type="button">
                <div className="mp-mode-name">CO-OP OPS</div>
                <div className="mp-mode-desc">Team up vs AI waves</div>
              </button>
              <button className="mp-mode-tab" data-mode="dm" type="button">
                <div className="mp-mode-name">DEATHMATCH</div>
                <div className="mp-mode-desc">First to 15 frags · 5min</div>
              </button>
            </div>
          </div>

          <div className="mp-status" id="mpHostStatus">Waiting for connections...</div>
          <div className="setting-row" style={{ maxWidth: 460, margin: '8px auto' }}>
            <label>Public Lobby (discoverable)</label>
            <button className="toggle-btn" id="mpPublicToggle" data-state="off" type="button">OFF</button>
          </div>

          <div className="mp-roster">
            <div className="mp-roster-label">SQUAD &middot; <span id="mpHostCount">1/8</span></div>
            <div id="mpHostRoster" />
          </div>
          <div style={{ marginTop: 16, display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button className="menu-btn" id="mpHostStart" type="button">DEPLOY SQUAD</button>
            <button className="menu-btn-small" id="mpHostCancel" type="button">DISBAND</button>
          </div>
        </div>

        <div id="mpJoinLobby" className="hidden">
          <div className="settings-hint">Enter the 6-character code from your squad leader.</div>
          <div className="mp-code-input-wrap">
            <input
              type="text"
              id="mpJoinInput"
              maxLength={6}
              placeholder="------"
              className="mp-code-input"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
            />
          </div>
          <div className="mp-status" id="mpJoinStatus" />
          <div style={{ marginTop: 16, display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button className="menu-btn" id="mpJoinConnect" type="button">CONNECT</button>
            <button className="menu-btn-small" id="mpJoinCancel" type="button">BACK</button>
          </div>
        </div>

        <div id="mpJoinedLobby" className="hidden">
          <div className="settings-hint" id="mpJoinedHint">Connected. Waiting for squad leader to deploy.</div>
          <div className="mp-roster">
            <div className="mp-roster-label">SQUAD</div>
            <div id="mpJoinedRoster" />
          </div>
          <div style={{ marginTop: 16 }}>
            <button className="menu-btn-small" id="mpJoinedLeave" type="button">LEAVE SQUAD</button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SettingsMenu() {
  return (
    <div id="settingsMenu" className="menu-screen hidden">
      <div className="menu-content settings-content">
        <div className="game-title" style={{ fontSize: 'clamp(28px, 5vw, 48px)', letterSpacing: 4 }}>SETTINGS</div>
        <div className="menu-divider" />

        <div className="settings-tabs">
          <button className="set-tab active" data-tab="keys" type="button">KEY BINDINGS</button>
          <button className="set-tab" data-tab="sens" type="button">SENSITIVITY</button>
          <button className="set-tab" data-tab="audio" type="button">AUDIO &amp; FX</button>
        </div>

        <div className="settings-panel" id="setPanelKeys">
          <div className="settings-hint">Click a binding then press the new key. Press ESC to cancel.</div>
          <div className="bindings-grid" id="bindingsGrid" />
          <button className="menu-btn-small" id="btnResetKeys" type="button">RESET TO DEFAULTS</button>
        </div>

        <div className="settings-panel hidden" id="setPanelSens">
          <div className="setting-row">
            <label htmlFor="sensHip">Mouse Sensitivity (Hip)</label>
            <input type="range" id="sensHip" min="0.0005" max="0.005" step="0.0001" defaultValue="0.0022" />
            <span className="setting-val" id="sensHipVal">2.2</span>
          </div>
          <div className="setting-row">
            <label htmlFor="sensAds">Mouse Sensitivity (ADS)</label>
            <input type="range" id="sensAds" min="0.0003" max="0.003" step="0.0001" defaultValue="0.0011" />
            <span className="setting-val" id="sensAdsVal">1.1</span>
          </div>
          <div className="setting-row">
            <label htmlFor="sensMobile">Mobile Look Sensitivity</label>
            <input type="range" id="sensMobile" min="0.002" max="0.012" step="0.0005" defaultValue="0.006" />
            <span className="setting-val" id="sensMobileVal">6.0</span>
          </div>
          <div className="setting-row">
            <label htmlFor="invertY">Invert Y Axis</label>
            <button className="toggle-btn" id="invertY" data-state="off" type="button">OFF</button>
          </div>
          <div className="setting-row">
            <label htmlFor="fovHip">FOV (Hip)</label>
            <input type="range" id="fovHip" min="60" max="100" step="1" defaultValue="75" />
            <span className="setting-val" id="fovHipVal">75</span>
          </div>
        </div>

        <div className="settings-panel hidden" id="setPanelAudio">
          <div className="setting-row">
            <label htmlFor="volMaster">Master Volume</label>
            <input type="range" id="volMaster" min="0" max="1" step="0.05" defaultValue="0.4" />
            <span className="setting-val" id="volMasterVal">40%</span>
          </div>
          <div className="setting-row">
            <label htmlFor="camShake">Camera Shake</label>
            <button className="toggle-btn on" id="camShake" data-state="on" type="button">ON</button>
          </div>
          <div className="setting-row">
            <label htmlFor="showHitmarkers">Show Hit Markers</label>
            <button className="toggle-btn on" id="showHitmarkers" data-state="on" type="button">ON</button>
          </div>
          <div className="setting-row">
            <label htmlFor="showDmgNum">Show Damage Numbers</label>
            <button className="toggle-btn" id="showDmgNum" data-state="off" type="button">OFF</button>
          </div>
        </div>

        <div style={{ marginTop: 16 }}>
          <button className="menu-btn" id="btnSettingsBack" type="button">SAVE &amp; BACK</button>
        </div>
      </div>
    </div>
  );
}

export function GameMenus() {
  return (
    <>
      <MultiplayerMenu />
      <SettingsMenu />
    </>
  );
}
