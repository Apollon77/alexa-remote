// Only type checked: the package as a TypeScript application in ES module format sees it
import DefaultExport, { AlexaRemote, type InitOptions, type DndStateChangeEvent } from 'alexa-remote2';

const options: InitOptions = { proxyOnly: true };
const alexa: AlexaRemote = new DefaultExport();
alexa.init(options, (err?: Error | null) => void err);
alexa.on('ws-dnd-state-change', (event: DndStateChangeEvent) => void event.enabled);
