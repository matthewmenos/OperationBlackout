export function GameOverlay() {
  return (
    <>
      <div id="orientPrompt" className="orient-prompt">
        <div className="orient-icon" />
        <div className="orient-text">ROTATE DEVICE</div>
        <div className="orient-sub">// LANDSCAPE MODE REQUIRED //</div>
      </div>

      <div id="pauseMenu" className="menu-screen hidden">
        <div className="menu-content">
          <div className="overlay-message paused-msg">PAUSED</div>
          <div className="menu-divider" />
          <button className="menu-btn" id="btnResume">RESUME</button>
          <button className="menu-btn" id="btnPauseSettings">CONTROLS &amp; SETTINGS</button>
          <button className="menu-btn" id="btnQuit">ABORT MISSION</button>
        </div>
      </div>

      <div id="gameOverMenu" className="menu-screen hidden">
        <div className="menu-content">
          <div className="overlay-message game-over-msg">KIA</div>
          <div className="mission-failed-message">// MISSION FAILED //</div>
          <div className="final-stats" id="finalStatsDead" />
          <div>
            <button className="menu-btn" id="btnRetry">REDEPLOY</button>
            <button className="menu-btn" id="btnMenuFromDeath">MAIN MENU</button>
          </div>
        </div>
      </div>

      <div id="victoryMenu" className="menu-screen hidden">
        <div className="menu-content">
          <div className="overlay-message victory-msg">VICTORY</div>
          <div className="mission-complete-message">// ALL HOSTILES NEUTRALIZED //</div>
          <div className="final-stats" id="finalStatsWin" />
          <div>
            <button className="menu-btn" id="btnRetryWin">PLAY AGAIN</button>
            <button className="menu-btn" id="btnMenuFromWin">MAIN MENU</button>
          </div>
        </div>
      </div>

      <div id="loadingOverlay" className="loading-overlay">
        <div className="loading-text" id="loadingText">FETCHING TACTICAL DATA</div>
        <div className="loading-bar"><div className="loading-fill" id="loadingFill" /></div>
      </div>

      <div id="mpRespawn" className="mp-respawn">
        <div className="mp-respawn-msg">ELIMINATED</div>
        <div className="mp-respawn-killer" id="mpRespawnKiller">— BY OPERATOR —</div>
        <div className="mp-respawn-timer" id="mpRespawnTimer">3</div>
        <div className="mp-respawn-sub">// RESPAWNING //</div>
      </div>

      <div id="hud">
        <div className="damage-overlay" id="damageOverlay" />
        <div className="muzzle-flash" id="muzzleFlash" />
        <div className="mp-squad-hud" id="mpSquadHud" />
        <div id="mpNameplates" style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 6 }} />
        <div className="mp-match-hud" id="mpMatchHud" style={{ display: 'none' }}>
          <div className="mp-match-hud-frag"><span id="mpMatchFrags">0</span> / <span id="mpMatchLimit">15</span></div>
          <div className="mp-match-hud-time" id="mpMatchTime">5:00</div>
        </div>

        <div className="scope-overlay" id="scopeOverlay">
          <div className="scope-vignette" />
          <div className="scope-circle">
            <div className="scope-reticle">
              <div className="reticle-h-l" />
              <div className="reticle-h-r" />
              <div className="reticle-v-t" />
              <div className="reticle-v-b" />
              <div className="reticle-center" />
              <div className="reticle-mil reticle-mil-1" />
              <div className="reticle-mil reticle-mil-2" />
              <div className="reticle-mil reticle-mil-3" />
              <div className="reticle-mil reticle-mil-4" />
              <div className="reticle-range">RNG·350M</div>
              <div className="reticle-zoom">x10</div>
            </div>
          </div>
        </div>

        <div className="crosshair" id="crosshair">
          <span className="ct-top" /><span className="ct-bot" /><span className="ct-left" />
          <span className="ct-right" /><span className="ct-dot" />
        </div>
        <div className="hitmarker" id="hitmarker" />

        <div className="minimap-container">
          <div className="minimap-label">// TAC MAP //</div>
          <div className="minimap-frame">
            <div className="minimap-corner mc-tl" /><div className="minimap-corner mc-tr" />
            <div className="minimap-corner mc-bl" /><div className="minimap-corner mc-br" />
            <canvas id="minimapCanvas" width="180" height="180" />
          </div>
        </div>

        <div className="weather-widget" id="weatherWidget">
          <div className="wx-label">// LIVE INTEL //</div>
          <div className="wx-loc" id="wxLoc">LOCATING...</div>
          <div className="wx-row"><span id="wxTemp">--°</span> · <span id="wxCond">---</span> · <span id="wxWind">-- KT</span></div>
        </div>

        <div className="objective">
          <div className="objective-label">OBJECTIVE</div>
          <div className="objective-text" id="objectiveText">ELIMINATE HOSTILES IN AREA</div>
          <div className="vehicle-prompt" id="vehiclePrompt" />
        </div>

        <div className="game-stats">
          <div className="stat-line"><span>DISTRICT</span><span id="waveNum">1</span></div>
          <div className="stat-line"><span>HOSTILES</span><span id="enemyCount">0</span></div>
          <div className="stat-line"><span>INTEL</span><span id="intelNum">0/5</span></div>
          <div className="stat-line"><span>SCORE</span><span id="scoreNum">0</span></div>
          <div className="stat-line"><span>KILLS</span><span id="killNum">0</span></div>
        </div>

        <div className="kill-feed" id="killFeed" />
        <div className="score-popup" id="scorePopup">+100</div>
        <div className="wave-announce" id="waveAnnounce">
          <div className="wave-label">WAVE INCOMING</div>
          <div className="wave-num" id="waveAnnNum">1</div>
        </div>

        <div className="kill-streak-banner" id="killStreakBanner">
          <div className="ks-title" id="ksTitle">DOUBLE KILL</div>
          <div className="ks-sub" id="ksSub">+150 BONUS</div>
        </div>
        <div className="hit-dir-indicator" id="hitDirIndicator"><div className="hit-dir-arc" /></div>
        <div className="killcam" id="killcam">
          <div className="killcam-label">KILLED BY</div>
          <div className="killcam-name" id="killcamName">OPERATOR</div>
        </div>
        <div className="tac-sprint-overlay" id="tacSprintOverlay" />

        <div className="stats-panel">
          <div className="stat-row">
            <div className="stat-label"><span>HEALTH</span><span className="stat-value" id="healthVal">100</span></div>
            <div className="stat-bar"><div className="stat-fill health-fill" id="healthBar" style={{ width: '100%' }} /></div>
          </div>
          <div className="stat-row">
            <div className="stat-label"><span>ARMOR</span><span className="stat-value" id="armorVal">50</span></div>
            <div className="stat-bar"><div className="stat-fill armor-fill" id="armorBar" style={{ width: '100%' }} /></div>
          </div>
        </div>

        <div className="weapon-panel">
          <div className="weapon-name" id="weaponName">M4 CARBINE</div>
          <div className="ammo-display">
            <span className="ammo-mag" id="ammoMag">30</span><span className="ammo-sep">/</span>
            <span className="ammo-reserve" id="ammoReserve">120</span>
          </div>
          <div className="reload-prompt hidden" id="reloadPrompt">PRESS R TO RELOAD</div>
        </div>
      </div>

      <div id="mobileControls" className="mobile-controls">
        <div className="joy-zone" id="joyZone">
          <div className="joy-base" /><div className="joy-stick" id="joyStick" />
        </div>
        <div className="weapon-switch">
          <button className="ws-btn active" data-weapon="rifle">1</button>
          <button className="ws-btn" data-weapon="pistol">2</button>
          <button className="ws-btn" data-weapon="shotgun">3</button>
          <button className="ws-btn" data-weapon="sniper">4</button>
        </div>
        <div className="look-zone" id="lookZone" />
        <button className="action-btn ab-fire" id="btnFire">FIRE</button>
        <button className="action-btn ab-ads" id="btnAds">ADS</button>
        <button className="action-btn ab-jump" id="btnJump">JUMP</button>
        <button className="action-btn ab-reload" id="btnReload">RELOAD</button>
        <button className="action-btn ab-crouch" id="btnCrouch">CROUCH</button>
        <button className="action-btn ws-pause" id="btnPauseMobile">II</button>
      </div>
    </>
  );
}
