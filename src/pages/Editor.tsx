import { useEffect, useState, useRef, type ReactNode, type FormEvent } from "react";
import "./Editor.css";
import { auth, googleProvider, db, redirectDiag } from "../firebase/firebaseConfig";
import { collection, query, onSnapshot, doc } from "firebase/firestore";
import { signInWithRedirect, getRedirectResult, signInWithEmailAndPassword, sendPasswordResetEmail, signOut, onAuthStateChanged, User } from "firebase/auth";
import { useNavigate, useLocation, Routes, Route, Navigate } from "react-router-dom";
import { FaHome, FaSignOutAlt, FaStore, FaClipboardCheck, FaChartPie, FaBars, FaTimes, FaChevronLeft, FaChevronRight, FaClipboardList, FaCog, FaMotorcycle, FaHeadset, FaFileInvoiceDollar, FaMoneyBillWave, FaBreadSlice, FaCalculator, FaWallet, FaUsers } from "react-icons/fa";
import OrdersManager from "../components/OrdersManager";
import StockManager from "../components/StockManager";
import Dashboard from "../components/Dashboard";
import StoreEditor from "../components/StoreEditor";
import CajaManager from "../components/CajaManager";
import AdminSettings from "../components/AdminSettings";
import CostManager from "../components/CostManager";
import ProductsSection from "../components/ProductsSection";
import BillsManager from "../components/BillsManager";
import PagosManager from "../components/PagosManager";
import CustomersPage from "../components/CustomersPage";
import ProductsRankingPage from "../components/ProductsRankingPage";
import BestPeriodsPage from "../components/BestPeriodsPage";
import RiderDashboard from "../components/RiderDashboard";
import RiderSettings from "../components/RiderSettings";
import { useCart } from "../context/CartContext";
// Capa visual unificada del panel: debe importarse al final para ganar a los estilos de cada componente
import "./EditorTheme.css";

interface NavItem {
  key: string;
  label: string;
  icon: ReactNode;
  color: string;
  path: string;
  visible: boolean;
  active: boolean;
  badge?: number;
}

interface NavGroup {
  label?: string;
  items: NavItem[];
}

const GOOGLE_REDIRECT_FLAG = "elfaro:googleRedirectAt";
const ADMIN_EMAILS = (import.meta.env.VITE_ADMIN_EMAIL || "").split(",").map((e: string) => e.trim());

export default function Editor() {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [message, setMessage] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginInfo, setLoginInfo] = useState<string | null>(null);
  // Abierto desde el ícono de la pantalla de inicio del iPhone ("Abrir como app web").
  const isStandaloneApp = typeof window !== "undefined" && ((navigator as Navigator & { standalone?: boolean }).standalone === true
    || window.matchMedia?.('(display-mode: standalone)').matches);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const { adminPermissions, hasSecondaryProfile, activeProfile, profileNames, switchProfile } = useCart();
  const [switchOpen, setSwitchOpen] = useState(false);
  const [switchTarget, setSwitchTarget] = useState<'primary' | 'secondary' | null>(null);
  const [switchCode, setSwitchCode] = useState('');
  const [switchError, setSwitchError] = useState(false);

  const navigate = useNavigate();
  const location = useLocation();
  const [pendingOrdersCount, setPendingOrdersCount] = useState(0);
  const sidebarRef = useRef<HTMLDivElement>(null);

  // Determine active tab based on path
  const currentPath = location.pathname.replace('/editor', '').split('/')[1] || 'dashboard';
  // Caja queda montada una vez visitada para no perder las ventas pendientes al cambiar de sección
  const [cajaVisited, setCajaVisited] = useState(false);
  useEffect(() => { if (currentPath === 'caja') setCajaVisited(true); }, [currentPath]);
  const [pendingSalesCount, setPendingSalesCount] = useState(0);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        sidebarRef.current &&
        !sidebarRef.current.contains(event.target as Node) &&
        mobileMenuOpen &&
        window.innerWidth < 850
      ) {
        setMobileMenuOpen(false);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [mobileMenuOpen]);

  // Al volver de Google por redirección: si Firebase no pudo completar el login, antes no se
  // veía nada (quedaba el login otra vez). Mostramos el código para poder diagnosticarlo.
  useEffect(() => {
    // Marca puesta en handleLogin justo antes de irse a Google: así sabemos que esta carga
    // es la vuelta, aunque Firebase no haya recibido nada.
    let startedAt = 0;
    try {
      startedAt = Number(localStorage.getItem(GOOGLE_REDIRECT_FLAG) || 0);
      localStorage.removeItem(GOOGLE_REDIRECT_FLAG);
    } catch { /* sin localStorage */ }
    const cameBack = startedAt > 0 && Date.now() - startedAt < 15 * 60 * 1000;
    let referrerPath = "";
    try { referrerPath = document.referrer ? new URL(document.referrer).host + new URL(document.referrer).pathname : "ninguno"; } catch { referrerPath = "?"; }

    getRedirectResult(auth)
      .then(async (result) => {
        if (!cameBack || result) return;
        await auth.authStateReady();
        if (auth.currentUser) return;
        const secs = Math.round((Date.now() - startedAt) / 1000);
        setMessage(`Volviste de Google pero no llegó la sesión. Probá entrar con email. (diag: ss=${redirectDiag}; ref=${referrerPath}; ${secs}s)`);
      })
      .catch((error) => {
        const code = (error as { code?: string })?.code || "desconocido";
        console.error("Error al volver de Google:", error);
        setMessage(`Google no pudo completar el inicio de sesión (${code}). Probá entrar con email. (diag: ss=${redirectDiag}; ref=${referrerPath})`);
      });
  }, []);

  useEffect(() => {
    let roleUnsub: (() => void) | null = null;

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (roleUnsub) {
        roleUnsub();
        roleUnsub = null;
      }

      if (user && user.email) {
        if (user.email === 'sairebautista@gmail.com' || ADMIN_EMAILS.includes(user.email)) {
          setCurrentUser(user);
          setCheckingAuth(false);
        } else {
          roleUnsub = onSnapshot(doc(db, "admin_roles", user.email.toLowerCase()), { includeMetadataChanges: true }, (roleDoc) => {
            // Si el caché local no tiene el rol (app recién abierta, sin señal, caché borrado)
            // esperamos la respuesta del servidor: antes esto cerraba la sesión y mostraba el login.
            if (!roleDoc.exists() && roleDoc.metadata.fromCache) return;
            if (roleDoc.exists()) {
              setCurrentUser(user);
            } else {
              signOut(auth);
              setCurrentUser(null);
              alert("⛔ Acceso denegado: Este email no tiene permisos de administrador.");
            }
            setCheckingAuth(false);
          }, (e) => {
            console.error(e);
            setCurrentUser(null);
            setCheckingAuth(false);
          });
        }
      } else {
        // No user, or anonymous user (no email)
        if (user && !user.email) {
          // You might want to let them stay anonymous for the store, but they aren't admin.
          // Don't sign them out to not break their cart, but don't set them as admin.
          setCurrentUser(null);
        } else {
          setCurrentUser(null);
        }
        setCheckingAuth(false);
      }
    });
    return () => {
      unsubscribe();
      if (roleUnsub) roleUnsub();
    };
  }, []);



  // Global Listener for Pending Count
  useEffect(() => {
    if (!currentUser) return;

    const q = query(collection(db, "orders"));
    const unsubscribe = onSnapshot(q, (snapshot) => {
      // Logic for Pending Count
      const count = snapshot.docs.filter(doc => {
        const data = doc.data();
        const status = data.status || "pendiente";
        return status !== "cancelado" && status !== "entregado" && data.isTestOrder !== true;
      }).length;
      setPendingOrdersCount(count);
    });

    return () => unsubscribe();
  }, [currentUser]);

  const handleLogin = async () => {
    // Siempre por redirección (authDomain propio, ver firebaseConfig). Con ventana emergente,
    // en la app web del iPhone Google se abre en un Safari aparte que no puede devolverle la
    // sesión a la app y la ventana queda colgada. Para ese caso está el login con email.
    try {
      try { localStorage.setItem(GOOGLE_REDIRECT_FLAG, String(Date.now())); } catch { /* sin localStorage */ }
      await signInWithRedirect(auth, googleProvider);
    } catch (error) {
      try { localStorage.removeItem(GOOGLE_REDIRECT_FLAG); } catch { /* sin localStorage */ }
      console.error("Error login:", error);
      setMessage("Error al iniciar sesión con Google");
    }
  };

  // Email + contraseña: no abre ventanas ni sale de la página, funciona igual en la app web
  // del iPhone. Una cuenta creada con Google no tiene contraseña: se crea con el mail de
  // "crear o recuperar contraseña" y desde ahí sirven los dos métodos para el mismo usuario.
  const handleEmailLogin = async (e: FormEvent) => {
    e.preventDefault();
    setMessage(null); setLoginInfo(null);
    setLoginBusy(true);
    try {
      await signInWithEmailAndPassword(auth, loginEmail.trim(), loginPassword);
    } catch (error) {
      const code = (error as { code?: string })?.code || "";
      if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found' || code === 'auth/invalid-email') {
        setMessage("Email o contraseña incorrectos. Si siempre entraste con Google, tocá \"Crear o recuperar contraseña\".");
      } else if (code === 'auth/too-many-requests') {
        setMessage("Demasiados intentos. Esperá unos minutos y probá de nuevo.");
      } else if (code === 'auth/network-request-failed') {
        setMessage("Sin conexión. Revisá internet y probá de nuevo.");
      } else {
        console.error("Error login email:", error);
        setMessage("No se pudo iniciar sesión.");
      }
    } finally {
      setLoginBusy(false);
    }
  };

  const handlePasswordReset = async () => {
    setMessage(null); setLoginInfo(null);
    const email = loginEmail.trim();
    if (!email) { setMessage("Escribí tu email arriba y volvé a tocar \"Crear o recuperar contraseña\"."); return; }
    setLoginBusy(true);
    try {
      await sendPasswordResetEmail(auth, email);
      setLoginInfo(`Te mandamos un mail a ${email} para crear tu contraseña. Revisá también spam.`);
    } catch (error) {
      console.error("Error reset password:", error);
      setMessage((error as { code?: string })?.code === 'auth/invalid-email' ? "Ese email no es válido." : "No se pudo enviar el mail. Probá de nuevo.");
    } finally {
      setLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    await signOut(auth);
    navigate("/");
  };

  const confirmSwitch = (target: 'primary' | 'secondary', code?: string) => {
    if (target === activeProfile) { setSwitchOpen(false); return; }
    if (switchProfile(target, code)) {
      setSwitchOpen(false);
      setMobileMenuOpen(false);
      navigate("/editor/");
    } else {
      setSwitchError(true);
    }
  };

  const handleNavClick = (path: string) => {
    navigate(path);
    setMobileMenuOpen(false);
  };

  const navGroups: NavGroup[] = [
    {
      items: [
        { key: "dashboard", label: "Resumen", icon: <FaChartPie />, color: '#3b82f6', path: "/editor/", visible: adminPermissions?.dashboard !== false, active: currentPath === "dashboard" || currentPath === "" || currentPath === "ranking-productos" || currentPath === "mejores-periodos" },
      ]
    },
    {
      label: "Día a día",
      items: [
        { key: "stock", label: "Stock", icon: <FaClipboardCheck />, color: '#eab308', path: "/editor/stock", visible: adminPermissions?.stock !== false, active: currentPath === "stock" },
        { key: "orders", label: "Pedidos", icon: <FaClipboardList />, color: '#a855f7', path: "/editor/orders/pos", visible: adminPermissions?.orders !== false, active: currentPath === "orders", badge: pendingOrdersCount },
        { key: "clientes", label: "Clientes", icon: <FaUsers />, color: '#0ea5e9', path: "/editor/clientes", visible: adminPermissions?.dashboard !== false, active: currentPath === "clientes" },
        { key: "caja", label: "Caja", icon: <FaMoneyBillWave />, color: '#8b5cf6', path: "/editor/caja", visible: adminPermissions?.pos_sales !== false, active: currentPath === "caja", badge: pendingSalesCount },
      ]
    },
    {
      label: "Producción",
      items: [
        { key: "products", label: "Productos", icon: <FaBreadSlice />, color: '#f97316', path: "/editor/products", visible: adminPermissions?.costs !== false || adminPermissions?.products_stock_only === true, active: currentPath === "products" },
        { key: "costs", label: "Costos y Recetas", icon: <FaCalculator />, color: '#fb923c', path: "/editor/costs/recipes", visible: adminPermissions?.costs !== false, active: currentPath === "costs" },
      ]
    },
    {
      label: "Finanzas",
      items: [
        { key: "finanzas", label: adminPermissions?.pagos === true ? "Pagos" : "Empleados", icon: <FaWallet />, color: '#16a34a', path: adminPermissions?.pagos === true ? "/editor/finanzas" : "/editor/finanzas/empleados", visible: adminPermissions?.pagos === true || adminPermissions?.employees === true, active: currentPath === "finanzas" },
        { key: "bills", label: "Gastos", icon: <FaFileInvoiceDollar />, color: '#dc2626', path: "/editor/bills/gastos", visible: adminPermissions?.bills === true, active: currentPath === "bills" },
      ]
    },
    {
      label: "Tienda online",
      items: [
        { key: "store_editor", label: "Tienda", icon: <FaStore />, color: '#ec4899', path: "/editor/store_editor", visible: adminPermissions?.store_editor !== false, active: currentPath === "store_editor" },
      ]
    },
  ];

  const currentSectionLabel =
    navGroups.flatMap(g => g.items).find(i => i.active && i.visible)?.label
    || (currentPath === 'settings' ? 'Configuración' : currentPath.startsWith('rider') ? 'Reparto' : 'Panel Admin');

  if (checkingAuth || adminPermissions === null) {
    return <div style={{ marginTop: '100px', textAlign: 'center', fontSize: '1.2rem' }}>Verificando credenciales...</div>;
  }

  return (
    <div className="editor-page">
      {!currentUser ? (
        // --- VISTA DE LOGIN (SOLO GOOGLE) ---
        <div className="editor-login" style={{ textAlign: 'center', maxWidth: '400px', margin: '0 auto', padding: '40px', boxShadow: '0 4px 12px rgba(0,0,0,0.1)', borderRadius: '12px' }}>
          <h2 style={{ marginBottom: '10px' }}>Panel de Administración</h2>
          <p style={{ marginBottom: '30px', color: '#666' }}>Acceso exclusivo para personal autorizado</p>

          <button
            onClick={handleLogin}
            className="btn-primary"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '12px',
              width: '100%',
              padding: '12px',
              fontSize: '1rem',
              backgroundColor: '#fff',
              color: '#3c4043',
              border: '1px solid #dadce0',
              boxShadow: 'none'
            }}
          >
            <svg width="20" height="20" viewBox="0 0 18 18"><path d="M17.64 9.2c0-.637-.057-1.252-.164-1.841H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z" fill="#4285F4" /><path d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.715H.957v2.332A8.997 8.997 0 0 0 9 18z" fill="#34A853" /><path d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z" fill="#FBBC05" /><path d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.272C4.672 5.141 6.656 3.58 9 3.58z" fill="#EA4335" /></svg>
            Entrar con Google
          </button>

          {isStandaloneApp && (
            <p style={{ marginTop: '12px', fontSize: '0.85rem', color: '#92400e', background: '#fef3c7', padding: '8px 10px', borderRadius: '8px', textAlign: 'left' }}>
              En la app del iPhone, Google puede no volver a la app. Si te pasa, entrá con email y contraseña.
            </p>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', margin: '22px 0 16px', color: '#999', fontSize: '0.85rem' }}>
            <span style={{ flex: 1, height: '1px', background: '#e5e7eb' }} />
            o con email
            <span style={{ flex: 1, height: '1px', background: '#e5e7eb' }} />
          </div>

          <form onSubmit={handleEmailLogin} style={{ display: 'flex', flexDirection: 'column', gap: '10px', textAlign: 'left' }}>
            <input
              type="email"
              autoComplete="username"
              placeholder="Email"
              value={loginEmail}
              onChange={e => setLoginEmail(e.target.value)}
              required
              style={{ padding: '11px 12px', fontSize: '1rem', border: '1px solid #dadce0', borderRadius: '8px' }}
            />
            <input
              type="password"
              autoComplete="current-password"
              placeholder="Contraseña"
              value={loginPassword}
              onChange={e => setLoginPassword(e.target.value)}
              required
              style={{ padding: '11px 12px', fontSize: '1rem', border: '1px solid #dadce0', borderRadius: '8px' }}
            />
            <button type="submit" className="btn-primary" disabled={loginBusy} style={{ width: '100%', padding: '12px', fontSize: '1rem' }}>
              {loginBusy ? 'Entrando...' : 'Entrar con email'}
            </button>
            <button
              type="button"
              onClick={handlePasswordReset}
              disabled={loginBusy}
              style={{ background: 'none', border: 'none', color: '#2563eb', fontSize: '0.9rem', cursor: 'pointer', padding: '4px 0', textAlign: 'center' }}
            >
              Crear o recuperar contraseña
            </button>
          </form>

          {loginInfo && <div className="editor-msg" style={{ marginTop: '16px', color: '#15803d' }}>{loginInfo}</div>}
          {message && <div className="editor-msg" style={{ marginTop: '16px', color: 'red' }}>{message}</div>}
        </div>
      ) : (
        <div className="editor-layout">
          {/* Mobile Header logic */}
          <div className="mobile-header">
            <button className="burger-btn" onClick={() => setMobileMenuOpen(true)}>
              <FaBars />
            </button>
            <span>{currentSectionLabel}</span>
            {pendingOrdersCount > 0 && currentPath !== 'orders' && adminPermissions?.orders !== false && (
              <button className="mobile-header-orders" onClick={() => handleNavClick("/editor/orders/pos")}>
                <FaClipboardList /> {pendingOrdersCount}
              </button>
            )}
          </div>

          {/* Mobile Overlay */}
          {mobileMenuOpen && <div className="mobile-overlay" onClick={() => setMobileMenuOpen(false)} />}

          <aside ref={sidebarRef} className={`editor-sidebar ${mobileMenuOpen ? 'open' : ''} ${collapsed ? 'collapsed' : ''}`}>
            {/* Mobile close button */}
            <button className="sidebar-close-btn" onClick={() => setMobileMenuOpen(false)}>
              <FaTimes />
            </button>

            {/* Desktop Collapse Toggle */}
            <button className="sidebar-collapse-toggle desktop-only-flex" onClick={() => setCollapsed(!collapsed)}>
              {collapsed ? <FaChevronRight /> : <FaChevronLeft />}
            </button>

            <div className="sidebar-profile">
              <h3>Panel Admin</h3>
              <small>{currentUser.email}</small>
              {collapsed && <div className="collapsed-logo">EA</div>}
            </div>

            <nav>
              {navGroups.map((group, groupIdx) => {
                const visibleItems = group.items.filter(item => item.visible);
                if (visibleItems.length === 0) return null;
                return (
                  <div key={group.label || groupIdx} className="nav-group">
                    {group.label && <div className="nav-group-label">{group.label}</div>}
                    {visibleItems.map(item => (
                      <button
                        key={item.key}
                        className={item.active ? "active" : ""}
                        onClick={() => handleNavClick(item.path)}
                        title={item.label}
                      >
                        <div className="nav-icon" style={{ color: item.color }}>{item.icon}</div>
                        <span className="nav-text">{item.label}</span>
                        {!!item.badge && (
                          <span className={`sidebar-badge ${collapsed ? 'badge-mini' : ''}`}>{item.badge}</span>
                        )}
                      </button>
                    ))}
                  </div>
                );
              })}

              {adminPermissions?.is_rider === true && (
                <div className="nav-group">
                  <div className="nav-group-label">Reparto</div>
                  <button
                    className={currentPath === "rider" && location.pathname === "/editor/rider" ? "active" : ""}
                    onClick={() => handleNavClick("/editor/rider")}
                    title="Panel de Repartidor"
                  >
                    <div className="nav-icon" style={{ color: '#0ea5e9' }}><FaMotorcycle /></div>
                    <span className="nav-text">Panel de Repartidor</span>
                  </button>
                  <a
                    href="https://wa.me/5492995206821"
                    target="_blank"
                    rel="noreferrer"
                    style={{ textDecoration: 'none' }}
                  >
                    <button title="Soporte Técnico" style={{ width: '100%' }}>
                      <div className="nav-icon" style={{ color: '#ef4444' }}><FaHeadset /></div>
                      <span className="nav-text">Soporte Técnico</span>
                    </button>
                  </a>
                  <button
                    className={location.pathname === "/editor/rider-settings" ? "active" : ""}
                    onClick={() => handleNavClick("/editor/rider-settings")}
                    title="Configurar Respuestas Rápidas"
                  >
                    <div className="nav-icon" style={{ color: '#64748b' }}><FaCog /></div>
                    <span className="nav-text">Respuestas Rápidas</span>
                  </button>
                </div>
              )}

              <div className="sidebar-footer">
                {adminPermissions?.settings !== false && (
                  <button
                    className={currentPath === "settings" ? "active" : ""}
                    onClick={() => handleNavClick("/editor/settings")}
                    title="Configuración"
                  >
                    <div className="nav-icon" style={{ color: '#6b7280' }}><FaCog /></div>
                    <span className="nav-text">Configuración</span>
                  </button>
                )}
                <button onClick={() => navigate("/")} title="Ir al Inicio">
                  <div className="nav-icon" style={{ color: '#84cc16' }}><FaHome /></div>
                  <span className="nav-text">Ir al Inicio</span>
                </button>
                <button
                  onClick={hasSecondaryProfile ? () => { setSwitchOpen(true); setSwitchTarget(null); setSwitchCode(''); setSwitchError(false); } : handleLogout}
                  className="btn-logout-action"
                  title={hasSecondaryProfile ? "Cerrar sesión o cambiar de usuario" : "Cerrar Sesión"}
                >
                  <div className="nav-icon"><FaSignOutAlt /></div>
                  <span className="nav-text">{hasSecondaryProfile ? `${profileNames[activeProfile]} · Cerrar sesión / Cambiar usuario` : "Cerrar Sesión"}</span>
                </button>
              </div>
            </nav>
          </aside>

          <main className={`editor-content ${collapsed ? 'collapsed-mode' : ''} ${currentPath === 'caja' ? 'pos-active-tab' : ''} ${currentPath === 'orders' || currentPath === 'bills' ? 'editor-orders-fullbleed' : ''} ${currentPath === 'costs' || currentPath === 'products' ? 'editor-costs-fullbleed' : ''}`}>
            {cajaVisited && adminPermissions?.pos_sales !== false && (
              <div style={{ display: currentPath === 'caja' ? 'block' : 'none' }}>
                <CajaManager active={currentPath === 'caja'} onPendingSalesChange={setPendingSalesCount} />
              </div>
            )}
            <Routes>
              {adminPermissions?.dashboard !== false && <Route path="/" element={<Dashboard />} />}
              {adminPermissions?.dashboard !== false && <Route path="/clientes" element={<CustomersPage />} />}
              {adminPermissions?.dashboard !== false && <Route path="/ranking-productos" element={<ProductsRankingPage />} />}
              {adminPermissions?.dashboard !== false && <Route path="/mejores-periodos" element={<BestPeriodsPage />} />}
              <Route path="/perdidas" element={<Navigate to="/editor/bills/perdidas" replace />} />
              {/* El POS de venta se reemplazó por Stock → Productos (Caja es donde se vende) */}
              <Route path="/pos" element={<Navigate to="/editor/stock" replace />} />
              {adminPermissions?.pos_sales !== false && <Route path="/caja" element={null} />}
              {adminPermissions?.orders !== false && <Route path="/orders/*" element={<OrdersManager />} />}
              {adminPermissions?.store_editor !== false && <Route path="/store_editor" element={<StoreEditor />} />}
              {adminPermissions?.stock !== false && <Route path="/stock" element={<StockManager />} />}
              {adminPermissions?.settings !== false && <Route path="/settings" element={<AdminSettings />} />}
              {adminPermissions?.costs !== false && <Route path="/costs/*" element={<CostManager />} />}
              {(adminPermissions?.costs !== false || adminPermissions?.products_stock_only === true) && <Route path="/products/*" element={<ProductsSection />} />}
              {adminPermissions?.bills === true && <Route path="/bills/*" element={<BillsManager />} />}
              <Route path="/finanzas/*" element={<PagosManager />} />
              <Route path="/employees" element={<Navigate to="/editor/finanzas" replace />} />
              {adminPermissions?.is_rider === true && <Route path="/rider" element={<RiderDashboard />} />}
              {adminPermissions?.is_rider === true && <Route path="/rider-settings" element={<RiderSettings />} />}
              <Route path="*" element={
                (() => {
                  if (adminPermissions?.dashboard !== false) return <Navigate to="/editor/" replace />;
                  if (adminPermissions?.orders !== false) return <Navigate to="/editor/orders/deliveries" replace />;
                  if (adminPermissions?.pos_sales !== false) return <Navigate to="/editor/caja" replace />;
                  if (adminPermissions?.is_rider === true) return <Navigate to="/editor/rider" replace />;
                  if (adminPermissions?.costs !== false) return <Navigate to="/editor/costs" replace />;
                  if (adminPermissions?.products_stock_only === true) return <Navigate to="/editor/products" replace />;
                  if (adminPermissions?.stock !== false) return <Navigate to="/editor/stock" replace />;
                  if (adminPermissions?.store_editor !== false) return <Navigate to="/editor/store_editor" replace />;
                  if (adminPermissions?.bills === true) return <Navigate to="/editor/bills/gastos" replace />;
                  if (adminPermissions?.pagos === true) return <Navigate to="/editor/finanzas" replace />;
                  if (adminPermissions?.employees === true) return <Navigate to="/editor/finanzas/empleados" replace />;
                  if (adminPermissions?.settings !== false) return <Navigate to="/editor/settings" replace />;
                  return <div style={{ padding: '50px', textAlign: 'center' }}>No tienes permiso para ver ninguna sección.</div>;
                })()
              } />
            </Routes>
          </main>
        </div>
      )}

      {switchOpen && hasSecondaryProfile && (
        <div
          onClick={() => setSwitchOpen(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000, padding: '16px' }}
        >
          <div onClick={e => e.stopPropagation()} style={{ background: '#fff', borderRadius: '14px', padding: '24px', width: '100%', maxWidth: '360px', boxShadow: '0 10px 30px rgba(0,0,0,0.25)' }}>
            <h3 style={{ margin: '0 0 6px 0', color: '#1e293b' }}>Cambiar de usuario</h3>
            <p style={{ margin: '0 0 16px 0', color: '#64748b', fontSize: '0.9rem' }}>Estás como <b>{profileNames[activeProfile]}</b>.</p>

            {(['primary', 'secondary'] as const).map(p => (
              <button
                key={p}
                onClick={() => {
                  if (p === activeProfile) return;
                  setSwitchError(false);
                  setSwitchCode('');
                  if (p === 'primary') setSwitchTarget('primary');
                  else confirmSwitch('secondary');
                }}
                style={{
                  display: 'block', width: '100%', textAlign: 'left', padding: '12px 14px', marginBottom: '8px', borderRadius: '10px', cursor: p === activeProfile ? 'default' : 'pointer',
                  border: p === activeProfile ? '2px solid #10b981' : '1px solid #cbd5e1', background: p === activeProfile ? '#ecfdf5' : '#fff', fontSize: '1rem', color: '#1e293b'
                }}
              >
                {profileNames[p]}{p === activeProfile ? ' (actual)' : ''}
              </button>
            ))}

            {switchTarget === 'primary' && (
              <form
                onSubmit={e => { e.preventDefault(); confirmSwitch('primary', switchCode); }}
                style={{ marginTop: '12px' }}
              >
                <label style={{ display: 'block', fontSize: '0.9rem', color: '#475569', marginBottom: '6px' }}>
                  Código para entrar como {profileNames.primary}
                </label>
                <input
                  autoFocus
                  type="password"
                  inputMode="numeric"
                  value={switchCode}
                  onChange={e => { setSwitchCode(e.target.value); setSwitchError(false); }}
                  style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: '8px', border: `1px solid ${switchError ? '#ef4444' : '#cbd5e1'}`, fontSize: '1.1rem', letterSpacing: '4px' }}
                />
                {switchError && <div style={{ color: '#ef4444', fontSize: '0.85rem', marginTop: '6px' }}>Código incorrecto</div>}
                <button type="submit" style={{ marginTop: '10px', width: '100%', padding: '10px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: '8px', fontWeight: 'bold', cursor: 'pointer' }}>
                  Entrar
                </button>
              </form>
            )}

            <hr style={{ margin: '16px 0', border: 'none', borderTop: '1px solid #e2e8f0' }} />
            <button
              onClick={() => { setSwitchOpen(false); handleLogout(); }}
              style={{ width: '100%', padding: '10px', background: '#fff', color: '#ef4444', border: '1px solid #ef4444', borderRadius: '8px', cursor: 'pointer', fontWeight: 'bold' }}
            >
              Cerrar sesión de Google
            </button>
          </div>
        </div>
      )}

    </div>
  );
}
