const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const admin = require("firebase-admin");
const cors = require("cors")({ origin: true });

admin.initializeApp();
const db = admin.firestore();

require('dotenv').config();

const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;

/**
 * El SDK de Mercado Pago se carga de forma diferida: es una dependencia pesada y
 * cargarla en el arranque encarecía el "cold start" de TODAS las funciones, incluso
 * en pedidos en efectivo / retiro que nunca la usan.
 */
let mpClient = null;
const getMpClient = () => {
    if (!mpClient) {
        const { MercadoPagoConfig } = require("mercadopago");
        mpClient = new MercadoPagoConfig({ accessToken: MP_ACCESS_TOKEN });
    }
    return mpClient;
};

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
// Chats de repartidores (deben estar también en CHAT_ID). No reciben los pedidos de retiro en el local.
const RIDER_CHAT_ID = process.env.RIDER_CHAT_ID || "";

/** Escapa los caracteres especiales del Markdown (legacy) de Telegram para que un nombre no rompa el mensaje. */
const escapeTelegramMarkdown = (text) => String(text ?? "").replace(/([_*`[])/g, "\\$1");

/**
 * Avisa por Telegram de un pedido nuevo.
 * - `isPickup`: no se avisa a los repartidores (RIDER_CHAT_ID).
 * - `onlyRiders`: solo se avisa a los repartidores (ej. delivery cargado desde el POS,
 *   donde el admin ya sabe del pedido porque lo cargó él).
 */
const sendTelegramNotification = async (orderData) => {
    if (!BOT_TOKEN || !CHAT_ID) return;
    const isPickup = orderData.isPickup === true;
    const onlyRiders = orderData.onlyRiders === true;
    const nombre = escapeTelegramMarkdown(orderData.cliente?.nombre || '');
    const origen = orderData.fromPos ? ' (🛵 envío cargado en el local)' : (isPickup ? ' (🏪 retiro en el local)' : '');
    const direccion = orderData.fromPos && orderData.cliente?.direccion
        ? `\n📍 ${escapeTelegramMarkdown(orderData.cliente.direccion)}`
        : '';
    const adminMessage = `Tienes un nuevo pedido N° ${orderData.id || '?'} de *${nombre}*${origen}.${direccion}\nVisitar https://www.elfaropanificacion.com/editor/rider`;

    const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
    const riderIds = new Set(RIDER_CHAT_ID.split(",").map((id) => id.trim()).filter(Boolean));
    const chatIds = CHAT_ID.split(",").map((id) => id.trim()).filter(Boolean)
        .filter((id) => !(isPickup && riderIds.has(id)))
        .filter((id) => !onlyRiders || riderIds.has(id));

    const promises = chatIds.map(async (id) => {
        try {
            const response = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    chat_id: id.trim(),
                    text: adminMessage,
                    parse_mode: "Markdown",
                }),
            });
            if (!response.ok) console.error(`Telegram Error (ID: ${id}):`, await response.text());
        } catch (error) {
            console.error(`Telegram Network Error (ID: ${id}):`, error);
        }
    });

    await Promise.all(promises);
};


/** Consumo por venta en kg cuando el padre/hijo es por peso y el valor parece gramos (500 → 0.5). */
function normalizeUnitsToDeduct(unitsToDeduct, parentUnitType, childUnitType) {
    const u = Number(unitsToDeduct) || 0;
    if (u <= 0) return 0;
    const parentIsWeight = parentUnitType === "weight";
    const childIsWeight = childUnitType === "weight";
    if ((parentIsWeight || childIsWeight) && u >= 1) {
        return u / 1000;
    }
    return u;
}

function getDerivedChildStock(parentStock, unitsToDeduct, parentUnitType, childUnitType) {
    const deduct = normalizeUnitsToDeduct(unitsToDeduct, parentUnitType, childUnitType);
    if (!(deduct > 0)) return 0;
    return Math.max(0, Math.floor(parentStock / deduct + 1e-9));
}

exports.createPreference = onRequest((req, res) => {
    cors(req, res, async () => {
        if (req.method !== 'POST') {
            return res.status(405).send('Method Not Allowed');
        }

        try {
            const { items, orderId } = req.body;

            const body = {
                items: items.map(item => ({
                    title: item.name,
                    quantity: Number(item.quantity),
                    unit_price: Number(item.price),
                    currency_id: "ARS"
                })),
                back_urls: {
                    success: "https://www.elfaropanificacion.com/carrito",
                    failure: "https://www.elfaropanificacion.com/carrito",
                    pending: "https://www.elfaropanificacion.com/carrito"
                },
                auto_return: "approved",
                notification_url: `https://us-central1-el-faro-panaderia.cloudfunctions.net/mercadopagoWebhook?id=${orderId}`,
                // Nota: ID en query param para identificar orden, o usar external_reference
                external_reference: orderId
            };

            const { Preference } = require("mercadopago");
            const preference = new Preference(getMpClient());
            const result = await preference.create({ body });

            res.json({
                id: result.id,
                init_point: result.init_point
            });

        } catch (error) {
            console.error("Error creating preference:", error);
            res.status(500).json({ error: "Error al crear la preferencia de pago" });
        }
    });
});

exports.mercadopagoWebhook = onRequest(async (req, res) => {
    const paymentId = req.query.id || req.body.data?.id;
    const topic = req.query.topic || req.body.type;
    // Mercado Pago envía datos en body.data.id y type: 'payment'

    try {
        if (topic === 'payment') {
            // Aquí se consultaría a la API de MP para verificar el estado real del pago usando el paymentId
            // Por simplicidad, asumimos éxito si llegó el webhook, pero LO CORRECTO es consultar.
            // TODO: Implementar consulta de pago a MP.

            console.log("Payment notification received for:", paymentId);

            const { Payment } = require("mercadopago");
            const payment = await new Payment(getMpClient()).get({ id: paymentId });

            if (payment && payment.status === 'approved') {
                const orderId = payment.external_reference;
                if (orderId) {
                    await db.collection("orders").doc(orderId).update({
                        status: 'pendiente', // Now visible in dashboard
                        paymentStatus: 'approved',
                        paymentId: paymentId.toString(),
                        paymentDate: new Date()
                    });
                    console.log(`Order ${orderId} confirmed via webhook.`);
                }
            }
        }
        res.sendStatus(200);
    } catch (error) {
        console.error("Webhook error:", error);
        res.sendStatus(500);
    }
});

/**
 * minInstances: 1 mantiene una instancia siempre "caliente". Sin esto, el primer pedido
 * después de un rato de inactividad paga el arranque en frío (cargar Node + firebase-admin),
 * que es lo que hacía que el cliente esperara ~10 segundos en el checkout.
 * memory 512MiB da además más CPU, con lo que la transacción resuelve más rápido.
 */
exports.processOrder = onCall({ minInstances: 1, memory: "512MiB" }, async (request) => {
    try {
        const { cart, formData } = request.data;
        let { shippingCost, finalTotal } = request.data;
        const { discountAmount, discountText, userId, isTestOrder: clientWantsTestOrder } = request.data;

        // Red de seguridad: el front calcula el costo de envío con un listener de
        // Firestore (config/store_settings) que a veces todavía no resolvió cuando el
        // cliente confirma el pedido (ej. checkout ultrarrápido con datos guardados).
        // Eso hacía llegar pedidos de delivery con shippingCost 0, sin cobrarse el envío
        // y sin que quedara registrado en el ticket. Si detectamos ese caso, lo
        // recalculamos acá contra la config real antes de guardar el pedido.
        if (formData?.metodoEntrega === 'delivery' && (!shippingCost || shippingCost <= 0)) {
            try {
                const settingsSnap = await db.collection("config").doc("store_settings").get();
                const configShippingCost = Number(settingsSnap.data()?.shippingCost) || 0;
                if (configShippingCost > 0) {
                    const diff = configShippingCost - (Number(shippingCost) || 0);
                    shippingCost = configShippingCost;
                    finalTotal = (Number(finalTotal) || 0) + diff;
                }
            } catch (e) {
                console.error("No se pudo verificar el costo de envío contra config/store_settings:", e);
            }
        }

        const ADMIN_EMAILS = (process.env.VITE_ADMIN_EMAIL || process.env.ADMIN_EMAIL || "")
            .split(",")
            .map((e) => e.trim())
            .filter(Boolean);
        const callerEmail = request.auth?.token?.email;
        const isTestOrder = clientWantsTestOrder === true
            && callerEmail
            && ADMIN_EMAILS.includes(callerEmail);

        if (!cart || !Array.isArray(cart) || cart.length === 0) {
            throw new HttpsError("invalid-argument", "El carrito está vacío o es inválido.");
        }

        // Helper function
        const getBaseId = (item) => {
            if (item.baseProductId) return String(item.baseProductId);
            if (item.productId) return String(item.productId);
            const match = item.name ? item.name.match(/\(([^)]+)\)$/) : null;
            const variantName = match ? match[1] : null;

            if (variantName) {
                const suffix = `-${variantName}`;
                if (String(item.id).endsWith(suffix)) {
                    return String(item.id).substring(0, String(item.id).length - suffix.length);
                }
            }
            return String(item.id);
        };

        const result = await db.runTransaction(async (transaction) => {
            // 1. Gather product docs
            const productIdsToRead = new Set();
            cart.forEach(item => {
                if (item.isRaffleTicket) return;
                productIdsToRead.add(getBaseId(item));
            });

            const uniqueIds = Array.from(productIdsToRead);
            const refs = uniqueIds.map(id => db.collection("products").doc(id));
            const counterRef = db.collection("config").doc("order_counter");
            const identifier = formData.telefono || (request.auth?.token?.email) || 'Desconocido';

            // Round 1: fetch everything that doesn't depend on another read, in parallel
            const [docsSnap, counterSnap, rafflesSnap] = await Promise.all([
                Promise.all(refs.map(ref => transaction.get(ref))),
                transaction.get(counterRef),
                transaction.get(db.collection("raffles").where("isActive", "==", true).limit(1))
            ]);

            const productDocsMap = {};
            docsSnap.forEach((snap, i) => { if (snap.exists) productDocsMap[uniqueIds[i]] = snap.data(); });

            let currentOrderId = 1000;
            if (counterSnap.exists) {
                currentOrderId = (counterSnap.data().current || 999) + 1;
            }

            // Check Pack dependencies
            const parentIdsToFetch = new Set();
            cart.forEach(item => {
                const baseId = getBaseId(item);
                const pData = productDocsMap[baseId];
                if (pData?.stockDependency?.productId) parentIdsToFetch.add(pData.stockDependency.productId);
            });

            const activeRaffleId = !rafflesSnap.empty ? rafflesSnap.docs[0].id : null;
            const activeRaffleData = !rafflesSnap.empty ? rafflesSnap.docs[0].data() : null;
            const raffleIsPaid = activeRaffleData?.isPaid === true;
            // Sorteo pago: solo suman chance los boletos comprados en este pedido, no cualquier compra.
            const raffleTicketQuantity = cart
                .filter(item => item.isRaffleTicket && (!activeRaffleId || item.raffleId === activeRaffleId))
                .reduce((acc, item) => acc + (Number(item.quantity) || 1), 0);
            const parentIdsArr = Array.from(parentIdsToFetch);

            // Round 2: fetch parent products & the raffle participant (both now known), in parallel
            const [parentSnaps, partsSnap] = await Promise.all([
                parentIdsArr.length > 0
                    ? Promise.all(parentIdsArr.map(id => transaction.get(db.collection("products").doc(id))))
                    : Promise.resolve([]),
                activeRaffleId
                    ? transaction.get(
                        db.collection(`raffles/${activeRaffleId}/participants`)
                          .where("phoneOrEmail", "==", identifier)
                          .limit(1)
                      )
                    : Promise.resolve(null)
            ]);

            parentSnaps.forEach((snap, i) => { if (snap.exists) productDocsMap[parentIdsArr[i]] = snap.data(); });

            let raffleParticipantWrite = null;
            let raffleParticipantUpdate = null;
            if (activeRaffleId) {
                // Sorteo gratuito (comportamiento histórico): cualquier pedido suma 1 chance.
                // Sorteo pago: solo suma si el pedido incluye boletos comprados.
                const chancesToAdd = raffleIsPaid ? raffleTicketQuantity : 1;
                if (chancesToAdd > 0) {
                    if (partsSnap.empty) {
                        raffleParticipantWrite = {
                            ref: db.collection(`raffles/${activeRaffleId}/participants`).doc(),
                            data: {
                                name: formData.nombre || 'Cliente Web',
                                phoneOrEmail: identifier,
                                date: new Date(),
                                chances: chancesToAdd
                            }
                        };
                    } else {
                        const existingPartDoc = partsSnap.docs[0];
                        const existingChances = existingPartDoc.data().chances || 1;
                        raffleParticipantUpdate = {
                            ref: existingPartDoc.ref,
                            data: {
                                chances: existingChances + chancesToAdd,
                                date: new Date()
                            }
                        };
                    }
                }
            }

            // Info para el resumen que se le manda al cliente: si ya es participante del
            // sorteo activo (con chances de antes, de este pedido, o de ambos), se guarda
            // en el pedido para poder avisarle aunque este pedido en particular no haya
            // incluido la compra de un boleto.
            let raffleParticipationInfo = null;
            if (activeRaffleId) {
                const chancesToAdd = raffleIsPaid ? raffleTicketQuantity : 1;
                const existingChances = !partsSnap.empty ? (partsSnap.docs[0].data().chances || 0) : 0;
                const totalChances = existingChances + chancesToAdd;
                if (totalChances > 0) {
                    raffleParticipationInfo = {
                        raffleId: activeRaffleId,
                        raffleTitle: activeRaffleData?.title || 'Sorteo',
                        chancesAddedThisOrder: chancesToAdd,
                        totalChances
                    };
                }
            }

            const productsToUpdate = new Set();
            const stockMovementsToLog = [];
            const stockAlertsToLog = [];

            // 2. Validate & Deduct Stock
            for (const item of cart) {
                if (item.isRaffleTicket) continue;

                const baseId = getBaseId(item);
                const productData = productDocsMap[baseId];
                if (!productData) throw new HttpsError("failed-precondition", `Producto no encontrado: ${item.name}`);

                const qty = Number(item.quantity) || 1;

                let variantName = "";
                const nameMatch = item.name.match(/\(([^)]+)\)$/);
                if (nameMatch) variantName = nameMatch[1];

                // Pack/Derived
                if (productData.stockDependency && productData.stockDependency.productId) {
                    const parentId = productData.stockDependency.productId;
                    const parentData = productDocsMap[parentId];
                    if (!parentData) throw new HttpsError("failed-precondition", `Producto padre no encontrado para: ${item.name}`);

                    const unitsToDeduct = Number(productData.stockDependency.unitsToDeduct) || 1;
                    const totalDeduct = qty * unitsToDeduct;

                    const parentVIdx = variantName && parentData.variants
                        ? parentData.variants.findIndex(v => v.name === variantName)
                        : -1;

                    if (parentVIdx >= 0) {
                        const variant = parentData.variants[parentVIdx];
                        const currentStock = Number(variant.stockQuantity) || 0;

                        if (currentStock < totalDeduct) throw new HttpsError("failed-precondition", `Stock insuficiente: ${item.name} (${variantName})`);

                        variant.stockQuantity = currentStock - totalDeduct;
                        variant.stock = variant.stockQuantity > 0;
                        productsToUpdate.add(parentId);

                        stockMovementsToLog.push({
                            productId: parentId, productName: `${parentData.nombre || 'Desconocido'} (${variantName})`, quantity: totalDeduct,
                            observation: `Venta Derivado: ${item.name || 'Desconocido'}`,
                            stockAfter: variant.stockQuantity
                        });

                        if (variant.stockQuantity <= (parentData.minStock || 0)) {
                            stockAlertsToLog.push({
                                productId: parentId,
                                productName: `${parentData.nombre || 'Desconocido'} (${variantName})`,
                                message: `Stock bajo para ${parentData.nombre || 'Desconocido'} (${variantName}). Nivel actual: ${variant.stockQuantity}`,
                                createdAt: new Date(),
                                status: 'unread'
                            });
                        }
                    } else {
                        const currentStock = Number(parentData.stockQuantity) || 0;

                        if (currentStock < totalDeduct) throw new HttpsError("failed-precondition", `Stock insuficiente: ${item.name} (Pack)`);

                        parentData.stockQuantity = currentStock - totalDeduct;
                        parentData.stock = parentData.stockQuantity > 0;
                        productsToUpdate.add(parentId);

                        stockMovementsToLog.push({
                            productId: parentId, productName: parentData.nombre || 'Desconocido', quantity: totalDeduct,
                            observation: `Venta Derivado: ${item.name || 'Desconocido'}`,
                            stockAfter: parentData.stockQuantity
                        });

                        if(parentData.stockQuantity <= (parentData.minStock || 0)) {
                            stockAlertsToLog.push({
                                productId: parentId,
                                productName: parentData.nombre || 'Desconocido',
                                message: `Stock bajo para ${parentData.nombre || 'Desconocido'}. Nivel actual: ${parentData.stockQuantity}`,
                                createdAt: new Date(),
                                status: 'unread'
                            });
                        }
                    }

                } else {
                    // Standard/Variant
                    if (variantName && productData.variants) {
                        const vIdx = productData.variants.findIndex(v => v.name === variantName);
                        if (vIdx < 0) throw new HttpsError("failed-precondition", `Variante no encontrada: ${variantName}`);

                        const variant = productData.variants[vIdx];
                        const currentStock = Number(variant.stockQuantity) || 0;

                        if (currentStock < qty) throw new HttpsError("failed-precondition", `Stock insuficiente: ${item.name} (${variantName})`);

                        variant.stockQuantity = currentStock - qty;
                        variant.stock = variant.stockQuantity > 0;
                        productsToUpdate.add(baseId);
                    } else {
                        const currentStock = Number(productData.stockQuantity) || 0;
                        if (currentStock < qty) throw new HttpsError("failed-precondition", `Stock insuficiente: ${item.name}`);

                        productData.stockQuantity = currentStock - qty;
                        productData.stock = productData.stockQuantity > 0;
                        productsToUpdate.add(baseId);
                    }

                    stockMovementsToLog.push({
                        productId: baseId, productName: item.name || 'Desconocido', quantity: qty,
                        observation: `Pedido Web${variantName ? ` (Var: ${variantName})` : ''}`,
                        stockAfter: variantName && productData.variants
                            ? productData.variants.find(v => v.name === variantName)?.stockQuantity
                            : productData.stockQuantity
                    });
                    
                    if(productData.stockQuantity <= (productData.minStock || 0)) {
                         stockAlertsToLog.push({
                            productId: baseId,
                            productName: productData.nombre || 'Desconocido',
                            message: `Stock bajo para ${productData.nombre || 'Desconocido'}. Nivel actual: ${productData.stockQuantity}`,
                            createdAt: new Date(),
                            status: 'unread'
                        });
                    }
                }
            }

            // 2b. Sync derived children (e.g. "Pan 500g" when the parent's kg stock drops) inside
            // the same transaction, instead of a separate read+write pass after commit.
            const productsToUpdateArr = Array.from(productsToUpdate);
            const childrenSnaps = productsToUpdateArr.length > 0
                ? await Promise.all(
                    productsToUpdateArr.map(pid => transaction.get(
                        db.collection("products").where("stockDependency.productId", "==", pid)
                    ))
                )
                : [];

            const childUpdates = [];
            childrenSnaps.forEach((snap, idx) => {
                const pid = productsToUpdateArr[idx];
                const parentDoc = productDocsMap[pid] || {};
                const parentUnitType = parentDoc.unitType || "unit";
                const parentVariants = parentDoc.variants;
                const newParentStock = parentDoc.stockQuantity ?? 0;

                snap.forEach(childDoc => {
                    const childData = childDoc.data();
                    const dependency = childData.stockDependency;
                    if (!(dependency && dependency.unitsToDeduct > 0)) return;

                    const childUnitType = childData.unitType || "unit";
                    const childVariants = childData.variants;

                    if (childVariants && childVariants.length > 0) {
                        let changed = false;
                        const newVariants = childVariants.map(v => {
                            const parentStockForVariant = parentVariants
                                ? (parentVariants.find(pv => pv.name === v.name)?.stockQuantity ?? 0)
                                : newParentStock;
                            const newVal = getDerivedChildStock(
                                parentStockForVariant,
                                dependency.unitsToDeduct,
                                parentUnitType,
                                childUnitType
                            );
                            if (newVal !== (v.stockQuantity || 0)) changed = true;
                            return { ...v, stockQuantity: newVal, stock: newVal > 0 };
                        });
                        if (changed) {
                            childUpdates.push({ ref: childDoc.ref, variants: newVariants });
                        }
                        return;
                    }

                    const parentStockForChild = parentVariants
                        ? parentVariants.reduce((acc, pv) => acc + (Number(pv.stockQuantity) || 0), 0)
                        : newParentStock;
                    const newChildStock = getDerivedChildStock(
                        parentStockForChild,
                        dependency.unitsToDeduct,
                        parentUnitType,
                        childUnitType
                    );
                    if (childData.stockQuantity !== newChildStock) {
                        childUpdates.push({ ref: childDoc.ref, stockQuantity: newChildStock, stock: newChildStock > 0 });
                    }
                });
            });

            // 3. Write updates
            productsToUpdate.forEach(pid => {
                const d = productDocsMap[pid];
                transaction.update(db.collection("products").doc(pid), {
                    stockQuantity: d.stockQuantity, stock: d.stock, variants: d.variants || []
                });
            });

            childUpdates.forEach(u => {
                if (u.variants) {
                    transaction.update(u.ref, { variants: u.variants });
                } else {
                    transaction.update(u.ref, { stockQuantity: u.stockQuantity, stock: u.stock });
                }
            });

            // Update counter
            transaction.set(counterRef, { current: currentOrderId }, { merge: true });

            // Write Order
            const orderIdString = currentOrderId.toString();
            const orderRef = db.collection("orders").doc(orderIdString);

            // Congelamos el costo por unidad base de cada insumo, para que un aumento posterior
            // (ej. la hora del panadero) no revalúe las ventas pasadas. Lectura fuera de la
            // transacción: no hace falta bloquear los insumos y si falla, el pedido sigue igual.
            const rawMaterialUnitCosts = {};
            try {
                const rawIds = new Set();
                Object.values(productDocsMap).forEach(p => {
                    (p.recipe?.ingredients || []).forEach(ing => { if (ing?.rawMaterialId) rawIds.add(String(ing.rawMaterialId)); });
                });
                if (rawIds.size > 0) {
                    const rawSnaps = await db.getAll(...Array.from(rawIds).map(id => db.collection("raw_materials").doc(id)));
                    rawSnaps.forEach(s => {
                        if (!s.exists) return;
                        const m = s.data();
                        rawMaterialUnitCosts[s.id] = (Number(m.price) || 0) / (Number(m.baseQuantity) || 1);
                    });
                }
            } catch (e) {
                console.warn("No se pudieron congelar los costos de insumos", e);
            }
            const freezeIngredients = (ingredients) => ingredients.map(ing =>
                rawMaterialUnitCosts[ing?.rawMaterialId] !== undefined
                    ? { ...ing, unitCost: rawMaterialUnitCosts[ing.rawMaterialId] }
                    : ing
            );

            const finalItems = cart.map(item => {
                const baseId = getBaseId(item);
                const originalDoc = productDocsMap[baseId] || {};
                return {
                    ...item,
                    historicCost: originalDoc.recipe?.costPerUnit || 0,
                    historicIngredients: originalDoc.recipe?.ingredients ? {
                        ingredients: freezeIngredients(originalDoc.recipe.ingredients),
                        yield: originalDoc.recipe.yield || 1
                    } : null
                };
            });
            
            if (shippingCost > 0) {
                finalItems.push({
                    id: 'shipping-cost',
                    name: 'Envío',
                    price: shippingCost,
                    quantity: 1,
                    image: '',
                    stock: true
                });
            }

            if (discountAmount > 0) {
                finalItems.push({
                    id: 'pickup-discount',
                    name: discountText || 'Descuento Retiro Local',
                    price: -discountAmount,
                    quantity: 1,
                    image: '',
                    stock: true
                });
            }


            const newOrderData = {
                id: orderIdString,
                items: finalItems,
                total: Number(finalTotal) || 0,
                cliente: {
                    ...formData,
                    deviceId: userId || 'unknown'
                },
                date: new Date(),
                status: formData.metodoPago === 'mercadopago' ? "pending_payment" : "pending",
                paymentMethod: formData.metodoPago,
                userId: userId || null,
                ...(isTestOrder ? { isTestOrder: true } : {}),
                ...(raffleParticipationInfo ? { raffleParticipation: raffleParticipationInfo } : {})
            };
            transaction.set(orderRef, newOrderData);

            if (raffleParticipantWrite) {
                transaction.set(raffleParticipantWrite.ref, raffleParticipantWrite.data);
            }
            if (raffleParticipantUpdate) {
                transaction.update(raffleParticipantUpdate.ref, raffleParticipantUpdate.data);
            }

            // Log Movements
            stockMovementsToLog.forEach(mov => {
                const mRef = db.collection("stock_movements").doc();
                transaction.set(mRef, {
                    ...mov,
                    type: 'OUT',
                    reason: formData.metodoPago === 'mercadopago' ? 'Venta Online (MP)' : 'Venta Online',
                    date: new Date()
                });
            });

            // Log Alerts
            stockAlertsToLog.forEach(alert => {
                 const aRef = db.collection("stock_alerts").doc();
                 transaction.set(aRef, alert);
            });

            return {
                orderId: orderIdString,
                productsToUpdate: Array.from(productsToUpdate).map(id => ({ id, newStock: productDocsMap[id].stockQuantity })),
                raffleParticipation: raffleParticipationInfo
            };
        });

        // Los productos derivados (ej. "Pan 500g" cuando baja el kg del padre) ya se
        // sincronizan dentro de la misma transacción de arriba (ver "2b. Sync derived children").

        // 4. Handle MP Preference creation (outside transaction)
        let init_point = null;
        if (formData.metodoPago === 'mercadopago') {
            try {
                const preferenceItems = [...cart, ...(shippingCost > 0 ? [{ id: 'shipping-cost', name: 'Envío', price: shippingCost, quantity: 1, stock: true }] : [])];
                
                const body = {
                    items: preferenceItems.map(item => ({
                        title: item.name,
                        quantity: Number(item.quantity),
                        unit_price: Number(item.price),
                        currency_id: "ARS"
                    })),
                    back_urls: {
                        success: "https://www.elfaropanificacion.com/carrito?status=approved&external_reference=" + result.orderId,
                        failure: "https://www.elfaropanificacion.com/carrito",
                        pending: "https://www.elfaropanificacion.com/carrito"
                    },
                    auto_return: "approved",
                    notification_url: `https://us-central1-el-faro-panaderia.cloudfunctions.net/mercadopagoWebhook?id=${result.orderId}`,
                    external_reference: result.orderId
                };

                const { Preference } = require("mercadopago");
                const preference = new Preference(getMpClient());
                const mpResult = await preference.create({ body });
                init_point = mpResult.init_point;
            } catch (mpError) {
                console.error("Error generating MP preference after order saved:", mpError);
                // Order created but MP payment failed to start
                return { success: true, orderId: result.orderId, error_mp: true, raffleParticipation: result.raffleParticipation, shippingCost, total: Number(finalTotal) || 0 };
            }
        }

        // Send Telegram notification (don't await so it doesn't block response)
        sendTelegramNotification({
            id: result.orderId,
            cliente: { nombre: formData.nombre || 'Cliente Web' },
            // Retiro en el local: no se avisa a los repartidores (RIDER_CHAT_ID)
            isPickup: orderIsPickup({ cliente: formData }),
        }).catch(e => console.error("Error sending Telegram:", e));

        return {
            success: true,
            orderId: result.orderId,
            init_point: init_point,
            productsToUpdate: result.productsToUpdate, // Send this back in case frontend logic needs syncing
            raffleParticipation: result.raffleParticipation,
            // Envío y total con los que quedó guardado el pedido. Pueden diferir de lo que
            // mandó el front si la red de seguridad de arriba recalculó el envío, y el
            // ticket/WhatsApp del cliente tiene que mostrar lo mismo que el pedido.
            shippingCost,
            total: Number(finalTotal) || 0
        };

    } catch (error) {
        console.error("Error processOrder:", error);
        if (error instanceof HttpsError) {
            throw error;
        }
        throw new HttpsError("internal", error.message || "Error interno al procesar el pedido.");
    }
});

/** Normaliza texto para comparaciones (sin acentos, minúsculas) — misma lógica que OrdersManager.tsx */
function normalizeOrderText(v) {
    return String(v ?? "")
        .trim()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "");
}

/** Determina si un pedido es "retiro en el local" (no debe asignarse a ningún rider). */
function orderIsPickup(order) {
    const source = order.source;
    if (source === "pos_public" || source === "pos_wholesale" || source === "pos") return true;
    if (source === "pos_delivery") return false;

    const metodoEntrega = order.cliente?.metodoEntrega;
    if (metodoEntrega === "pickup") return true;
    if (metodoEntrega === "delivery") return false;

    const direccion = normalizeOrderText(order.cliente?.direccion);
    const indicaciones = normalizeOrderText(order.cliente?.indicaciones);
    return direccion.includes("retiro") || indicaciones.includes("retiro");
}

/**
 * Al crearse un pedido nuevo (web checkout o POS delivery), lo asigna automáticamente
 * al rider con auto_assign_orders habilitado, salvo que sea retiro en el local.
 */
exports.autoAssignRiderOnOrderCreate = onDocumentCreated("orders/{orderId}", async (event) => {
    const snap = event.data;
    if (!snap) return;

    const order = snap.data();
    if (orderIsPickup(order)) return;

    // Los delivery del POS se guardan directo en Firestore (no pasan por processOrder),
    // así que el aviso de Telegram a los repartidores sale desde acá.
    if (order.source === "pos_delivery" && !order.isTestOrder) {
        await sendTelegramNotification({
            id: order.id || event.params.orderId,
            cliente: { nombre: order.cliente?.nombre || "Cliente", direccion: order.cliente?.direccion || "" },
            fromPos: true,
            onlyRiders: true,
        }).catch(e => console.error("Error sending Telegram (POS delivery):", e));
    }

    if (order.assignedRider) return;

    const ridersSnap = await db.collection("admin_roles")
        .where("is_rider", "==", true)
        .where("auto_assign_orders", "==", true)
        .limit(1)
        .get();

    if (ridersSnap.empty) return;

    const riderEmail = ridersSnap.docs[0].id;
    await snap.ref.update({ assignedRider: riderEmail });
});
