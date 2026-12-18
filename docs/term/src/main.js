// The standalone page (index.html): the terminal fills the whole page.
// Everything else is in webterm.js, which web sites can also embed.
import { createWebTerm } from './webterm.js';

await createWebTerm(document.getElementById('terminal'), { standalone: true });
