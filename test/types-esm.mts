// Only type checked: the package as a TypeScript application in ES module format sees it
import DefaultExport, { AlexaRemote, type InitOptions, type DndStateChangeEvent, type Serial } from 'alexa-remote2';

const options: InitOptions = { proxyOnly: true };
const alexa: AlexaRemote = new DefaultExport();
alexa.init(options, (err?: Error | null) => void err);
alexa.on('ws-dnd-state-change', (event: DndStateChangeEvent) => void event.enabled);
alexa.getDevices((_err, res) => {
    const device = res!.devices[0];
    alexa.sendCommand(device, 'play', null);
    const typeName: string | null = alexa.find(device).deviceTypeFriendlyName;
    void typeName;
});
// @ts-expect-error the value can be null
alexa.find('Kitchen')!.deviceTypeFriendlyName.toUpperCase();

declare const serialOrString: Serial | string;
declare const serialOrNull: Serial | null;
const results: (Serial | null | undefined)[] = [alexa.find(serialOrString), alexa.find(serialOrNull)];
void results;

alexa.getDevicePreferences('Kitchen', (_err, preferences) => void preferences!.timeZoneId);
alexa.getDevicePreferences((_err, res) => void res!.devicePreferences[0].timeZoneId);
alexa.getDevicePreferences(null, (_err, res) => void res!.devicePreferences[0].timeZoneId);
// @ts-expect-error the value can be null
alexa.serialNumbers.S1.macAddress.toUpperCase();
// @ts-expect-error options or a cookie are required
alexa.init(undefined);
