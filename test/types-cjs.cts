// Only type checked: the package as a TypeScript application in CommonJS format sees it
import AlexaRemote = require('alexa-remote2');

const options: AlexaRemote.InitOptions = { proxyOnly: true };
const alexa: AlexaRemote = new AlexaRemote();
alexa.init(options, (err?: Error | null) => void err);
alexa.getDevices((_err, res) => {
    const device = res!.devices[0];
    alexa.sendCommand(device, 'play', null);
    const typeName: string | null = alexa.find(device).deviceTypeFriendlyName;
    void typeName;
});
// @ts-expect-error the value can be null
alexa.find('Kitchen')!.deviceTypeFriendlyName.toUpperCase();

declare const serialOrString: AlexaRemote.Serial | string;
declare const serialOrNull: AlexaRemote.Serial | null;
const results: (AlexaRemote.Serial | null | undefined)[] = [alexa.find(serialOrString), alexa.find(serialOrNull)];
void results;

alexa.getDevicePreferences('Kitchen', (_err, preferences) => void preferences!.timeZoneId);
alexa.getDevicePreferences((_err, res) => void res!.devicePreferences[0].timeZoneId);
alexa.getDevicePreferences(null, (_err, res) => void res!.devicePreferences[0].timeZoneId);
// @ts-expect-error the value can be null
alexa.serialNumbers.S1.macAddress.toUpperCase();
// @ts-expect-error options or a cookie are required
alexa.init(undefined);
