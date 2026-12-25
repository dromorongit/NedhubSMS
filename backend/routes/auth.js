const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { generateToken, verifyToken } = require('../utils/auth');
const { authenticate } = require('../middleware/auth');
const User = require('../models/User');
const OTP = require('../models/OTP');
const EmailService = require('../services/EmailService');
const validator = require('validator');
const { auth: authLogger } = require('../utils/logger');

// Rate limiting store for auth endpoints (in-memory, use Redis in production)
const rateLimitStore = {
  resendVerification: { lastSent: 0, attempts: 0, email: '' },
  forgotPassword: { lastSent: 0, attempts: 0, email: '' }
};

// Rate limiting helper - per email
const checkRateLimit = (type, email, cooldownMs = 60000, maxAttempts = 3) => {
  const now = Date.now();
  const record = rateLimitStore[type];
  
  // Reset if cooldown period has passed or different email
  if (record.email !== email || now - record.lastSent > cooldownMs * maxAttempts) {
    record.attempts = 0;
    record.email = email;
    record.lastSent = 0;
  }
  
  // Check cooldown since last attempt
  if (record.lastSent > 0 && now - record.lastSent < cooldownMs) {
    const timeLeft = Math.ceil((cooldownMs - (now - record.lastSent)) / 1000);
    return { allowed: false, message: `Please wait ${timeLeft} seconds before requesting again.` };
  }
  
  if (record.attempts >= maxAttempts) {
    const timeLeft = Math.ceil((record.lastSent + (cooldownMs * maxAttempts) - now) / 1000);
    return { allowed: false, message: `Too many attempts. Please try again in ${Math.ceil(timeLeft / 60)} minutes.` };
  }
  
  record.attempts++;
  record.lastSent = now;
  record.email = email;
  return { allowed: true };
};

// Generate secure token
const generateSecureToken = () => {
  return crypto.randomBytes(32).toString('hex');
};

// Hash token for storage (optional security enhancement)
const hashToken = (token) => {
  return crypto.createHash('sha256').update(token).digest('hex');
};

// User registration
router.post('/register', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    const rawPhone = String(req.body.phone || '').replace(/[\s\-()]/g, '');

    // Validate input
    if (!name || !email || !password || !rawPhone) {
      return res.status(400).json({
        success: false,
        message: 'All fields are required',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (!validator.isEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email format',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    // Ghana mobile number: 0XXXXXXXXX or +233XXXXXXXXX, saved as 0XXXXXXXXX
    const phoneMatch = rawPhone.match(/^(?:\+?233|0)([25]\d{8})$/);
    if (!phoneMatch) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid Ghana mobile number, e.g. 0244123456',
        error: { code: 'VALIDATION_ERROR' }
      });
    }
    const phone = `0${phoneMatch[1]}`;

    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: 'User already exists',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    // Create user as 'pending' - user cannot login until they verify email
    const user = await User.create({ 
      phone, name, 
      email, 
      password,
      status: 'pending',
      isEmailVerified: false
    });

    // Generate OTP for email verification
    const otp = OTP.generateOTP();
    await OTP.create({
      email,
      otp,
      purpose: 'email_verification'
    });

    // Send verification email in background
    EmailService.sendVerificationOTP(email, name, otp)
      .then(sent => sent
        ? console.log('[AUTH] Verification email sent successfully')
        : console.error('[AUTH] Verification email was NOT sent to', email))
      .catch(err => console.error('[AUTH] Failed to send verification email:', err.message));

    res.status(201).json({
      success: true,
      message: 'Verification code sent to your email. Please verify to activate your account.',
      data: { email }
    });
  } catch (error) {
    console.error('[AUTH] Registration error:', error);
    res.status(500).json({
      success: false,
      message: 'Registration failed',
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        details: error.message
      }
    });
  }
});

// User login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    
    console.log('[AUTH] Login attempt for email:', email);
    authLogger.info('Login attempt', { email });

    // Validate input
    if (!email || !password) {
      console.log('[AUTH] Missing email or password');
      return res.status(400).json({
        success: false,
        message: 'Email and password are required',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    // Check if user exists
    const user = await User.findOne({ email });
    if (!user) {
      console.log('[AUTH] User not found:', email);
      authLogger.warn('Login failed - user not found', { email });
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials',
        error: { code: 'INVALID_CREDENTIALS' }
      });
    }

    console.log('[AUTH] User found:', user._id, 'Role:', user.role);
    
    // Compare passwords
    const isMatch = await user.matchPassword(password);
    console.log('[AUTH] Password match result:', isMatch);
    
    if (!isMatch) {
      console.log('[AUTH] Password mismatch for user:', email);
      authLogger.warn('Login failed - password mismatch', { email, userId: user._id });
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials',
        error: { code: 'INVALID_CREDENTIALS' }
      });
    }

    // Check if user account is pending (not verified yet)
    if (user.status === 'pending') {
      authLogger.warn('Login failed - email not verified', { email, userId: user._id });
      return res.status(403).json({
        success: false,
        message: 'Please verify your email first. Check your inbox for the verification code.',
        error: { code: 'EMAIL_NOT_VERIFIED' },
        requiresVerification: true,
        email: user.email
      });
    }

    // Check if user account is suspended
    if (user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        message: 'Your account has been suspended. Contact support.',
        error: { code: 'ACCOUNT_SUSPENDED' }
      });
    }

    // Generate JWT token
    const token = generateToken(user._id, user.role);
    console.log('[AUTH] Login successful for:', email, 'Role:', user.role);
    authLogger.info('Login successful', { 
      userId: user._id, 
      role: user.role,
      email: email
    });

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        token,
        userId: user._id,
        user: {
          _id: user._id,
          name: user.name,
          email: user.email,
          role: user.role,
          status: user.status
        }
      }
    });
    } catch (error) {
      console.error('[AUTH] Login error:', error);
      res.status(500).json({
        success: false,
        message: 'Login failed',
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          details: error.message
        }
      });
    }
});

// Verify email with OTP
router.post('/verify-email', async (req, res) => {
  try {
    const { email, otp } = req.body;

    // Validate input
    if (!email || !otp) {
      return res.status(400).json({
        success: false,
        message: 'Email and OTP are required',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (!validator.isEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email format',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    // Find and verify OTP
    const result = await OTP.findAndVerifyOTP(email, otp, 'email_verification');

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: result.message,
        error: { code: 'INVALID_OTP' }
      });
    }

    // Update user email verification status and activate account
    const user = await User.findOneAndUpdate(
      { email },
      { isEmailVerified: true, emailVerifiedAt: new Date(), status: 'active' },
      { new: true }
    ).select('-password');

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        error: { code: 'NOT_FOUND' }
      });
    }

    // Generate JWT token
    const token = generateToken(user._id, user.role);

    // Send admin notification (non-blocking - don't fail user verification if this fails)
    EmailService.sendAdminUserVerifiedNotification(user)
      .then(success => {
        if (success) {
          console.log(`[AUTH] Admin notification sent for verified user: ${user.email}`);
        }
      })
      .catch(err => {
        console.error(`[AUTH][ERROR] Failed to send admin notification:`, err.message);
      });

    res.json({
      success: true,
      message: 'Email verified successfully',
      data: {
        token,
        user
      }
    });
    } catch (error) {
      console.error('[AUTH] Email verification error:', error);
      res.status(500).json({
        success: false,
        message: 'Email verification failed',
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          details: error.message
        }
      });
    }
});

// Request password reset OTP
router.post('/request-password-reset', async (req, res) => {
  try {
    const { email } = req.body;

    // Validate input
    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email is required',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (!validator.isEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email format',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    // Check rate limit for forgot password
    const rateLimitCheck = checkRateLimit('forgotPassword', email, 60000, 3); // 1 minute cooldown, 3 attempts
    if (!rateLimitCheck.allowed) {
      return res.status(429).json({
        success: false,
        message: rateLimitCheck.message,
        error: { code: 'RATE_LIMIT_EXCEEDED' }
      });
    }

    // Check if user exists
    const user = await User.findOne({ email });
    if (!user) {
      // Don't reveal if user exists or not for security
      return    res.json({
      success: true,
      message: 'If an account exists with this email, you will receive a password reset code',
      data: { email }
    });
    }

    // Delete any existing OTPs for this email and purpose
    await OTP.deleteMany({ email, purpose: 'password_reset' });

    // Generate and send OTP
    const otp = OTP.generateOTP();
    await OTP.create({
      email,
      otp,
      purpose: 'password_reset'
    });

    // Send password reset email
    await EmailService.sendPasswordResetOTP(email, user.name, otp);

    res.json({
      success: true,
      message: 'If an account exists with this email, you will receive a password reset code',
      data: { email }
    });
    } catch (error) {
      console.error('[AUTH] Password reset request error:', error);
      res.status(500).json({
        success: false,
        message: 'Password reset request failed',
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          details: error.message
        }
      });
    }
});

// Reset password with OTP
router.post('/reset-password', async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;

    // Validate input
    if (!email || !otp || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Email, OTP, and new password are required',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (!validator.isEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email format',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    // Find and verify OTP
    const result = await OTP.findAndVerifyOTP(email, otp, 'password_reset');

    if (!result.success) {
      return res.status(400).json({
        success: false,
        message: result.message,
        error: { code: 'INVALID_OTP' }
      });
    }

    // Find user and update password
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        error: { code: 'NOT_FOUND' }
      });
    }

    // Update password (will be hashed by pre-save hook)
    user.password = newPassword;
    await user.save();

    res.json({
      success: true,
      message: 'Password reset successfully',
      data: { email }
    });
    } catch (error) {
      console.error('[AUTH] Password reset error:', error);
      res.status(500).json({
        success: false,
        message: 'Password reset failed',
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          details: error.message
        }
      });
    }
});

// Resend OTP
router.post('/resend-otp', async (req, res) => {
  try {
    const { email, purpose } = req.body;

    // Validate input
    if (!email || !purpose) {
      return res.status(400).json({
        success: false,
        message: 'Email and purpose are required',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (!validator.isEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email format',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    if (!['email_verification', 'password_reset'].includes(purpose)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid purpose',
        error: { code: 'VALIDATION_ERROR' }
      });
    }

    // Check rate limit for resend verification
    if (purpose === 'email_verification') {
      const rateLimitCheck = checkRateLimit('resendVerification', email, 60000, 3); // 1 minute cooldown, 3 attempts
      if (!rateLimitCheck.allowed) {
        return res.status(429).json({
          success: false,
          message: rateLimitCheck.message,
          error: { code: 'RATE_LIMIT_EXCEEDED' }
        });
      }
    }

    // Check if user exists
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        error: { code: 'NOT_FOUND' }
      });
    }

    // If purpose is email_verification but user is already verified
    if (purpose === 'email_verification' && user.isEmailVerified) {
      return res.status(400).json({
        success: false,
        message: 'Email is already verified',
        error: { code: 'EMAIL_ALREADY_VERIFIED' }
      });
    }

    // Delete any existing OTPs for this email and purpose
    await OTP.deleteMany({ email, purpose });

    // Generate and send OTP
    const otp = OTP.generateOTP();
    await OTP.create({
      email,
      otp,
      purpose
    });

    // Send email based on purpose
    const sent = purpose === 'email_verification'
      ? await EmailService.sendVerificationOTP(email, user.name, otp)
      : await EmailService.sendPasswordResetOTP(email, user.name, otp);

    if (!sent) {
      return res.status(502).json({
        success: false,
        message: 'We could not send the email. Please try again shortly.',
        error: { code: 'EMAIL_SEND_FAILED' }
      });
    }

    res.json({
      success: true,
      message: 'OTP sent successfully',
      data: { email }
    });
    } catch (error) {
      console.error('[AUTH] Resend OTP error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to resend OTP',
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          details: error.message
        }
      });
    }
});

// Verify token
router.get('/verify', authenticate, async (req, res) => {
  try {
    console.log('[AUTH] Verify endpoint - userId:', req.user.userId);
    authLogger.info('Token verification endpoint called', { userId: req.user.userId });
    
    const user = await User.findById(req.user.userId).select('-password');
    if (!user) {
      authLogger.warn('User not found during verification', { userId: req.user.userId });
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ user });
  } catch (error) {
    console.error(error);
    authLogger.error('Verify token endpoint error', { error: error.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get current user profile
router.get('/me', authenticate, async (req, res) => {
  try {
    console.log('[AUTH] Me endpoint - userId:', req.user.userId);
    authLogger.info('Get user profile endpoint called', { userId: req.user.userId });
    
    const user = await User.findById(req.user.userId).select('-password');
    if (!user) {
      authLogger.warn('User not found in profile endpoint', { userId: req.user.userId });
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ user });
  } catch (error) {
    console.error(error);
    authLogger.error('Get user profile error', { error: error.message });
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
