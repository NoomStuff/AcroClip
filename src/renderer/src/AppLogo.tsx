import icon from "../../../build/icon.svg?no-inline";

export function AppLogo({ size = 24 }: { size?: number }) {
   return <img className="app-logo" src={icon} width={size} height={size} alt="" aria-hidden="true" draggable={false} />;
}
