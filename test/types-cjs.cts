// Only type checked: the package as a TypeScript application in CommonJS format sees it
import AlexaRemote = require('alexa-remote2');

const options: AlexaRemote.InitOptions = { proxyOnly: true };
const alexa: AlexaRemote = new AlexaRemote();
alexa.init(options, (err?: Error | null) => void err);
