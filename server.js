require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// Configuración de la conexión a la base de datos
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  port: process.env.DB_PORT || 3306,
  ssl: {
    rejectUnauthorized: false // Requerido para conexiones seguras en la nube (Aiven)
  },
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

// Ruta de prueba
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'Backend funcionando correctamente' });
});

// Obtener todas las categorías únicas que existen en la tabla productos
app.get('/api/categorias', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT DISTINCT categoria FROM productos WHERE categoria IS NOT NULL AND estado = 1');
    res.json(rows.map(r => r.categoria));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al obtener categorías' });
  }
});

// Obtener productos (con opción de filtrar por categoría)
app.get('/api/productos', async (req, res) => {
  const { categoria } = req.query;
  try {
    let query = 'SELECT * FROM productos WHERE estado = 1';
    let params = [];
    
    if (categoria) {
      query += ' AND categoria = ?';
      params.push(categoria);
    }
    
    const [rows] = await pool.query(query, params);
    res.json(rows);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error al obtener productos' });
  }
});

// Guardar una nueva venta simulada
app.post('/api/ventas', async (req, res) => {
  const { cliente_id, usuario_id, total, detalles } = req.body;
  // detalles debe ser un array: [{ producto_id, cantidad, precio, subtotal }]
  
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    
    // 1. Insertar en tabla ventas
    const [ventaResult] = await connection.query(
      'INSERT INTO ventas (cliente_id, usuario_id, total, estado) VALUES (?, ?, ?, ?)',
      [cliente_id || 1, usuario_id || 1, total, 'ACTIVA']
    );
    const venta_id = ventaResult.insertId;
    
    // 2. Insertar en tabla detalle_venta
    for (const item of detalles) {
      await connection.query(
        'INSERT INTO detalle_venta (venta_id, producto_id, cantidad, precio, subtotal) VALUES (?, ?, ?, ?, ?)',
        [venta_id, item.producto_id, item.cantidad, item.precio, item.subtotal]
      );
      // El trigger 'disminuir_stock' en la BD ya se encarga de reducir el stock.
    }
    
    await connection.commit();
    res.status(201).json({ message: 'Venta registrada exitosamente', venta_id });
  } catch (error) {
    await connection.rollback();
    console.error(error);
    res.status(500).json({ error: 'Error al procesar la venta' });
  } finally {
    connection.release();
  }
});

// ==========================================
// MIGRACION APP MOVIL (Rutas .php simuladas)
// ==========================================

app.post('/api/login.php', async (req, res) => {
  const { usuario, password } = req.body;
  try {
    const [rows] = await pool.query('SELECT id, usuario, nombre, rol FROM usuarios WHERE usuario = ? AND password = ?', [usuario, password]);
    if (rows.length > 0) res.json({ success: true, user: rows[0] });
    else res.json({ success: false, message: 'Usuario o contraseña incorrectos' });
  } catch (error) { res.json({ success: false, message: 'Error de BD' }); }
});

app.all('/api/caja.php', async (req, res) => {
  const action = req.query.action;
  try {
    if (action === 'status') {
      const { usuario_id } = req.query;
      const [rows] = await pool.query("SELECT id, monto_inicial FROM caja WHERE usuario_id=? AND estado='ABIERTA'", [usuario_id]);
      if (rows.length > 0) res.json({ success: true, abierta: true, caja_id: rows[0].id, monto_inicial: parseFloat(rows[0].monto_inicial) });
      else res.json({ success: true, abierta: false });
    } 
    else if (action === 'abrir') {
      const { usuario_id, monto_inicial } = req.body;
      const [check] = await pool.query("SELECT id FROM caja WHERE usuario_id=? AND estado='ABIERTA'", [usuario_id]);
      if (check.length > 0) return res.json({ success: false, message: 'Ya tienes una caja abierta.' });
      await pool.query("INSERT INTO caja (usuario_id, monto_inicial, estado) VALUES (?, ?, 'ABIERTA')", [usuario_id, monto_inicial]);
      res.json({ success: true, message: 'Caja abierta correctamente.' });
    }
    else if (action === 'cerrar') {
      const { usuario_id, caja_id, monto_inicial } = req.body;
      const [vRows] = await pool.query("SELECT IFNULL(SUM(total),0) AS total FROM ventas WHERE DATE(fecha)=CURDATE() AND usuario_id=? AND estado != 'CANCELADA'", [usuario_id]);
      const ventas = vRows[0].total;
      
      const [dRows] = await pool.query("SELECT IFNULL(SUM(d.total),0) AS total FROM devoluciones d INNER JOIN ventas v ON d.venta_id = v.id WHERE DATE(d.fecha)=CURDATE() AND v.usuario_id=?", [usuario_id]);
      const devoluciones = dRows.length > 0 ? dRows[0].total : 0;
      
      const totalCaja = parseFloat(monto_inicial) + parseFloat(ventas) - parseFloat(devoluciones);
      await pool.query("UPDATE caja SET total_ventas=?, total_devoluciones=?, total_caja=?, estado='CERRADA', fecha_cierre=NOW() WHERE id=?", [ventas, devoluciones, totalCaja, caja_id]);
      
      res.json({ success: true, message: 'Caja cerrada', resumen: { fondo: monto_inicial, ventas, devoluciones, totalCaja } });
    }
  } catch (error) { res.json({ success: false, message: 'Error de servidor' }); }
});

app.get('/api/productos.php', async (req, res) => {
  const { action, search } = req.query;
  try {
    if (action === 'list') {
      const query = `SELECT * FROM productos WHERE nombre LIKE ? OR codigo_barras LIKE ? LIMIT 50`;
      const val = `%${search || ''}%`;
      const [rows] = await pool.query(query, [val, val]);
      res.json({ success: true, productos: rows });
    } else if (action === 'alertas') {
      const [rows] = await pool.query('SELECT * FROM productos WHERE stock <= stock_minimo');
      res.json({ success: true, total: rows.length, alertas: rows });
    }
  } catch (error) { res.json({ success: false, message: 'Error' }); }
});

app.get('/api/obtener_corte.php', async (req, res) => {
  const { usuario_id } = req.query;
  try {
    const [vRows] = await pool.query("SELECT IFNULL(SUM(total),0) AS total FROM ventas WHERE DATE(fecha)=CURDATE() AND usuario_id=? AND estado != 'CANCELADA'", [usuario_id]);
    const ventas = vRows[0].total;
    const [dRows] = await pool.query("SELECT IFNULL(SUM(d.total),0) AS total FROM devoluciones d INNER JOIN ventas v ON d.venta_id = v.id WHERE DATE(d.fecha)=CURDATE() AND v.usuario_id=?", [usuario_id]);
    const devoluciones = dRows.length > 0 ? dRows[0].total : 0;
    res.json({ success: true, ventas, devoluciones, totalFinal: ventas - devoluciones });
  } catch (error) { res.json({ success: false }); }
});

app.get('/api/reportes_ventas.php', async (req, res) => {
  res.json({ success: true, ventas: [] }); // Simplificado temporalmente
});

app.get('/api/reportes.php', async (req, res) => {
  res.json({ success: true, reportes: { ingresos: 0 } }); // Simplificado
});

app.get('/api/graficas.php', async (req, res) => {
  res.json({ success: true, total: 0, labels: [], data: [] }); // Simplificado
});

app.get('/api/usuarios.php', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT id, usuario, nombre, rol FROM usuarios');
    res.json({ success: true, usuarios: rows });
  } catch (error) { res.json({ success: false }); }
});

app.post('/api/guardar_corte.php', async (req, res) => {
  res.json({ success: true, message: 'Corte guardado' });
});


const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Servidor corriendo en el puerto ${PORT}`);
});
