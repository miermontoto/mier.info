// versiones fijadas, cargadas bajo demanda: /webutils/ ejecuta los scripts de todas las utilidades
const CDN = 'https://cdn.jsdelivr.net/npm';
const PDF_LIB_URL = `${CDN}/pdf-lib@1.17.1/dist/pdf-lib.esm.min.js`;
const PDFJS_ROOT = `${CDN}/pdfjs-dist@6.4.299`;

const PDF_MIME = 'application/pdf';
const PDF_EXTENSION = /\.pdf$/i;
const OUTPUT_SUFFIX = '-flat.pdf';
const PRINT_ID = 'xfa-printed';
const HIDDEN_CLASS = 'hidden';
const ERROR_CLASS = 'error';
const DRAGOVER_CLASS = 'dragover';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

const MESSAGES = {
	loading: 'reading…',
	encrypted: 'encrypted pdf: remove its protection before flattening',
	static: (hasXfa, count, flattened) =>
		`${hasXfa ? 'xfa removed' : 'no xfa found'} · ${plural(count, 'field')} ${flattened ? 'flattened' : 'kept'}`,
	dynamic: (pages) => `dynamic xfa · ${plural(pages, 'page')} rendered`,
};

// layout de impresión del visor de pdf.js (web/viewer.css); all: initial corta la herencia del sitio
// y se quita el contorno rojo de validación de los campos obligatorios, que no pinta nada en papel
const PAGE_CSS = `
	.pages { display: contents }
	.xfaPrintedPage {
		all: initial; display: block; position: relative; width: 100%; height: 100%;
		break-after: page; break-inside: avoid; font-family: sans-serif;
	}
	.xfaPrintedPage:last-child { break-after: auto }
	.xfaPrintedPage .xfaPage { position: absolute }
	.xfaLayer *:required { outline: none }
`;

// impresión a nivel de documento: solo queda el contenedor xfa, con alturas al 100% hasta la caja de @page.
// vive aquí y no en webutils.sass porque /webutils/ ejecuta este script sin cargar esa hoja
const DOCUMENT_PRINT_CSS = `
	@media print {
		html, body { display: block; height: 100%; margin: 0; padding: 0; background: none }
		body > :not(#${PRINT_ID}) { display: none !important }
		#${PRINT_ID} { display: block !important; height: 100% }
	}
`;

const input = document.getElementById('xfa-input');
const drop = document.getElementById('xfa-drop');
const fields = document.getElementById('xfa-fields');
const statusLine = document.getElementById('xfa-status');
const download = document.getElementById('xfa-download');
const printButton = document.getElementById('xfa-print');

// @page no funciona dentro de un shadow root: la hoja se adopta en el documento solo al imprimir
const printSheet = new CSSStyleSheet();

// documento pdf.js vivo: destruir su loadingTask descarga sus fuentes, que se necesitan al imprimir
let active = null;

// memoiza una carga asíncrona; si falla se descarta para poder reintentar
const lazy = (load) => {
	let promise;
	return () => promise ??= load().catch((error) => {
		promise = null;
		throw error;
	});
};

const loadPdfLib = lazy(() => import(PDF_LIB_URL));

const loadPdfjs = lazy(async () => {
	const pdfjs = await import(`${PDFJS_ROOT}/build/pdf.min.mjs`);
	pdfjs.GlobalWorkerOptions.workerSrc = `${PDFJS_ROOT}/build/pdf.worker.min.mjs`;
	return pdfjs;
});

// contenedor de impresión en shadow dom: aísla el css global del sitio (*, input...) del de pdf.js
const loadPrintRoot = lazy(() => new Promise((resolve, reject) => {
	const host = Object.assign(document.createElement('div'), { id: PRINT_ID, hidden: true });
	const pages = Object.assign(document.createElement('div'), { className: 'pages' });
	const style = Object.assign(document.createElement('style'), { textContent: PAGE_CSS });
	const link = Object.assign(document.createElement('link'), {
		rel: 'stylesheet',
		href: `${PDFJS_ROOT}/web/pdf_viewer.css`,
		onload: () => resolve(pages),
		onerror: () => {
			host.remove();
			reject(new Error(`failed to load ${link.href}`));
		},
	});
	host.attachShadow({ mode: 'open' }).append(link, style, pages);
	document.body.append(host);
}));

const show = (message, { error = false, action = null } = {}) => {
	statusLine.textContent = message;
	statusLine.classList.remove(HIDDEN_CLASS);
	statusLine.classList.toggle(ERROR_CLASS, error);
	download.classList.toggle(HIDDEN_CLASS, action !== download);
	printButton.classList.toggle(HIDDEN_CLASS, action !== printButton);
};

// xfa en el AcroForm + NeedsRendering en el catálogo: candidato a xfa dinámico
const inspect = (doc, { PDFName, PDFDict, PDFBool }) => ({
	hasXfa: !!doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict)?.has(PDFName.of('XFA')),
	needsRendering: doc.catalog.lookupMaybe(PDFName.of('NeedsRendering'), PDFBool)?.asBoolean() ?? false,
});

// flatten() de pdf-lib borra los widgets hijos de cada campo (p.ej. radios) pero deja sus referencias en /Annots
const pruneAnnots = (doc, { PDFName }) => doc.getPages().forEach(({ node }) => {
	const annots = node.Annots()?.asArray().filter((annot) => doc.context.lookup(annot));
	if (annots) node.set(PDFName.of('Annots'), doc.context.obj(annots));
});

// xfa estático: getForm() elimina el xfa y flatten() incrusta los campos acroform en las páginas
const flattenStatic = async (doc, lib, flattenFields) => {
	if (doc.isEncrypted) throw new Error(MESSAGES.encrypted);

	const form = doc.getForm();
	const count = form.getFields().length;
	if (flattenFields) {
		form.flatten();
		pruneAnnots(doc, lib);
	}
	doc.catalog.delete(lib.PDFName.of('NeedsRendering'));

	return { bytes: await doc.save(), count };
};

// xfa dinámico: el motor xfa de pdf.js genera html por página, que el navegador imprime como pdf
const renderDynamic = async (data) => {
	const [pdfjs, pages] = await Promise.all([loadPdfjs(), loadPrintRoot()]);
	const pdf = await pdfjs.getDocument({
		data,
		enableXfa: true,
		cMapUrl: `${PDFJS_ROOT}/cmaps/`,
		standardFontDataUrl: `${PDFJS_ROOT}/standard_fonts/`,
	}).promise;

	// pdf.js decide si el xfa es renderizable (sin campos acroform); si no, se trata como estático
	if (!pdf.isPureXfa) {
		await pdf.loadingTask.destroy();
		return null;
	}

	// mismo redondeo de escala que el visor de pdf.js
	const scale = Math.round(pdfjs.PixelsPerInch.PDF_TO_CSS_UNITS * 100) / 100;
	const viewports = pdf.allXfaHtml.children.map((xfaHtml) =>
		[xfaHtml, pdfjs.XfaLayer.getPageViewport(xfaHtml, { scale }).clone({ dontFlip: true })]);

	pages.replaceChildren(...viewports.map(([xfaHtml, viewport]) => {
		const page = Object.assign(document.createElement('div'), { className: 'xfaPrintedPage' });
		const div = document.createElement('div');
		pdfjs.XfaLayer.render({ viewport, div, xfaHtml, annotationStorage: pdf.annotationStorage, intent: 'print' });
		page.append(div);
		return page;
	}));

	// como el visor, se asume que todas las páginas tienen el tamaño de la primera
	const [, , width, height] = viewports[0][1].viewBox;
	printSheet.replaceSync(`@page { size: ${width}pt ${height}pt; margin: 0 } ${DOCUMENT_PRINT_CSS}`);
	await document.fonts.ready;

	return pdf;
};

const run = async (file) => {
	show(MESSAGES.loading);
	await active?.loadingTask.destroy();
	active = null;

	try {
		const lib = await loadPdfLib();
		const bytes = new Uint8Array(await file.arrayBuffer());
		const doc = await lib.PDFDocument.load(bytes, { ignoreEncryption: true });
		const { hasXfa, needsRendering } = inspect(doc, lib);

		// pdf.js transfiere el buffer a su worker: recibe una copia para no vaciar los streams de pdf-lib
		active = hasXfa && needsRendering ? await renderDynamic(bytes.slice()) : null;
		if (active) return show(MESSAGES.dynamic(active.allXfaHtml.children.length), { action: printButton });

		const { bytes: output, count } = await flattenStatic(doc, lib, fields.checked);
		URL.revokeObjectURL(download.href);
		download.href = URL.createObjectURL(new Blob([output], { type: PDF_MIME }));
		download.download = file.name.replace(PDF_EXTENSION, '') + OUTPUT_SUFFIX;
		show(MESSAGES.static(hasXfa, count, fields.checked), { action: download });
	} catch (error) {
		show(error.message, { error: true });
	}
};

// el diálogo de impresión del navegador guarda el formulario renderizado como pdf
const print = () => {
	document.adoptedStyleSheets = [...document.adoptedStyleSheets, printSheet];
	window.addEventListener('afterprint', () => {
		document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== printSheet);
	}, { once: true });
	window.print();
};

const select = () => input.files[0] && run(input.files[0]);

const highlight = (on) => (event) => {
	event.preventDefault();
	drop.classList.toggle(DRAGOVER_CLASS, on);
};

input.addEventListener('change', select);
fields.addEventListener('change', select);
printButton.addEventListener('click', print);
drop.addEventListener('dragover', highlight(true));
drop.addEventListener('dragleave', highlight(false));
drop.addEventListener('drop', (event) => {
	highlight(false)(event);
	input.files = event.dataTransfer.files;
	select();
});
