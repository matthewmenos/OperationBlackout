import { AccountPanel } from './components/AccountPanel';
import { GameMenus } from './components/GameMenus';
import { GameOverlay } from './components/GameOverlay';
import { MainMenu } from './components/MainMenu';

export function App() {
  return (
    <>
      <GameOverlay />
      <MainMenu />
      <div id="accountMenu" className="menu-screen hidden">
        <AccountPanel />
      </div>
      <GameMenus />
    </>
  );
}
