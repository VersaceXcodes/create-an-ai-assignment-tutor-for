import express, { Request, Response, NextFunction } from 'express';
import cors from "cors";
import dotenv from "dotenv";
import pkg from 'pg';
const { Pool } = pkg;
import jwt, { JwtPayload } from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import morgan from 'morgan';
import axios from 'axios';

dotenv.config();

interface AuthUser {
  id: number;
  email: string;
  name: string;
  created_at: string;
}

interface AuthRequest extends Request {
  user?: AuthUser;
}

interface DecodedToken extends JwtPayload {
  user_id: number;
  email: string;
}

const { DATABASE_URL, PGHOST, PGDATABASE, PGUSER, PGPASSWORD, PGPORT = 5432 } = process.env;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

const pool = new Pool(
  DATABASE_URL
    ? { 
        connectionString: DATABASE_URL, 
        ssl: { rejectUnauthorized: false } 
      }
    : {
        host: PGHOST,
        database: PGDATABASE,
        user: PGUSER,
        password: PGPASSWORD,
        port: Number(PGPORT),
        ssl: { rejectUnauthorized: false },
      }
);

const app = express();

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(morgan('dev'));

// Auth middleware
const authenticateToken = async (req: AuthRequest, res: Response, next: NextFunction) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ message: 'No token provided' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as DecodedToken;
    const result = await pool.query('SELECT id, email, name, created_at FROM users WHERE id = $1', [decoded.user_id]);
    
    if (result.rows.length === 0) {
      return res.status(401).json({ message: 'User not found' });
    }

    req.user = result.rows[0];
    next();
  } catch (error) {
    return res.status(403).json({ message: 'Invalid token' });
  }
};

// Auth routes
app.post('/api/auth/register', async (req: Request, res: Response) => {
  try {
    const { email, password, name } = req.body;

    const existingUser = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (existingUser.rows.length > 0) {
      return res.status(400).json({ message: 'User already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const result = await pool.query(
      'INSERT INTO users (email, password, name) VALUES ($1, $2, $3) RETURNING id, email, name, created_at',
      [email, hashedPassword, name]
    );

    const user = result.rows[0];
    const token = jwt.sign({ user_id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    res.status(201).json({ user, token });
  } catch (error: any) {
    console.error('Registration error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.post('/api/auth/login', async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;

    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (result.rows.length === 0) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const user = result.rows[0];
    const isValidPassword = await bcrypt.compare(password, user.password);

    if (!isValidPassword) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const token = jwt.sign({ user_id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '7d' });

    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        created_at: user.created_at
      },
      token
    });
  } catch (error: any) {
    console.error('Login error:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.get('/api/auth/verify', authenticateToken, (req: AuthRequest, res: Response) => {
  res.json({ user: req.user });
});

// Conversation routes
app.get('/api/conversations', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const result = await pool.query(
      'SELECT * FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC',
      [req.user!.id]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching conversations:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.post('/api/conversations', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { title, module_name, assignment_type } = req.body;
    const result = await pool.query(
      'INSERT INTO conversations (user_id, title, module_name, assignment_type) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.user!.id, title, module_name, assignment_type]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error creating conversation:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.get('/api/conversations/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const convResult = await pool.query(
      'SELECT * FROM conversations WHERE id = $1 AND user_id = $2',
      [id, req.user!.id]
    );

    if (convResult.rows.length === 0) {
      return res.status(404).json({ message: 'Conversation not found' });
    }

    const messagesResult = await pool.query(
      'SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
      [id]
    );

    res.json({
      ...convResult.rows[0],
      messages: messagesResult.rows
    });
  } catch (error) {
    console.error('Error fetching conversation:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.patch('/api/conversations/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { title } = req.body;
    
    const result = await pool.query(
      'UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3 RETURNING *',
      [title, id, req.user!.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Conversation not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating conversation:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.delete('/api/conversations/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM messages WHERE conversation_id = $1', [id]);
    await pool.query('DELETE FROM conversations WHERE id = $1 AND user_id = $2', [id, req.user!.id]);
    res.json({ message: 'Conversation deleted' });
  } catch (error) {
    console.error('Error deleting conversation:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.post('/api/conversations/:id/context', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { module_name, assignment_type, requirements, progress, stuck_point } = req.body;
    
    const result = await pool.query(
      `UPDATE conversations 
       SET module_name = $1, assignment_type = $2, requirements = $3, progress = $4, stuck_point = $5, updated_at = NOW()
       WHERE id = $6 AND user_id = $7 
       RETURNING *`,
      [module_name, assignment_type, requirements, progress, stuck_point, id, req.user!.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Conversation not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating context:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Message routes
app.post('/api/conversations/:id/messages', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { role, content } = req.body;
    
    const result = await pool.query(
      'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3) RETURNING *',
      [id, role, content]
    );

    await pool.query('UPDATE conversations SET updated_at = NOW() WHERE id = $1', [id]);

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error creating message:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.delete('/api/messages/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM messages WHERE id = $1', [id]);
    res.json({ message: 'Message deleted' });
  } catch (error) {
    console.error('Error deleting message:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

app.patch('/api/messages/:id', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { content } = req.body;
    
    const result = await pool.query(
      'UPDATE messages SET content = $1 WHERE id = $2 RETURNING *',
      [content, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Message not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating message:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// AI Chat endpoint
app.post('/api/ai/chat', async (req: Request, res: Response) => {
  try {
    const { messages } = req.body;

    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({ message: 'Messages array is required' });
    }

    // Get LaunchPulse credentials from environment
    const LAUNCHPULSE_AI_KEY = process.env.LAUNCHPULSE_AI_KEY;
    const LAUNCHPULSE_PROJECT_ID = process.env.LAUNCHPULSE_PROJECT_ID;
    const LAUNCHPULSE_API_URL = process.env.LAUNCHPULSE_API_URL || 'https://launchpulse.ai';

    if (!LAUNCHPULSE_AI_KEY || !LAUNCHPULSE_PROJECT_ID) {
      console.error('Missing LaunchPulse credentials');
      return res.status(500).json({ message: 'AI service not configured' });
    }

    // Call LaunchPulse AI proxy
    const response = await axios.post(`${LAUNCHPULSE_API_URL}/api/ai/proxy`, {
      projectId: LAUNCHPULSE_PROJECT_ID,
      token: LAUNCHPULSE_AI_KEY,
      messages,
      model: 'gpt-4o-mini',
      temperature: 0.7,
      max_tokens: 2000,
    }, {
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 60000,
    });

    res.json({ response: response.data.choices[0].message.content });
  } catch (error: any) {
    console.error('AI chat error:', error.response?.data || error.message);
    res.status(500).json({ 
      message: 'AI service error',
      error: error.response?.data || error.message 
    });
  }
});

// Feedback endpoint
app.post('/api/feedback', authenticateToken, async (req: AuthRequest, res: Response) => {
  try {
    const { message_id, conversation_id, rating } = req.body;
    
    const result = await pool.query(
      'INSERT INTO feedback (message_id, conversation_id, user_id, rating) VALUES ($1, $2, $3, $4) RETURNING *',
      [message_id, conversation_id, req.user!.id, rating]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error saving feedback:', error);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Health check
app.get('/health', (req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
