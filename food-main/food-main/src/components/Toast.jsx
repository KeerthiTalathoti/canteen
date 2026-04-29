import React from 'react';
import { motion } from 'framer-motion';
import { Check, X, AlertCircle, Info } from 'lucide-react';

const Toast = ({ id, message, type, onRemove }) => {
  React.useEffect(() => {
    const timer = setTimeout(() => onRemove(id), 3000);
    return () => clearTimeout(timer);
  }, [id, onRemove]);

  const bgColor = {
    success: 'bg-emerald-500/90',
    error: 'bg-red-500/90',
    warning: 'bg-amber-500/90',
    info: 'bg-blue-500/90',
  }[type];

  const Icon = {
    success: Check,
    error: X,
    warning: AlertCircle,
    info: Info,
  }[type];

  return (
    <motion.div
      initial={{ opacity: 0, y: -20, scale: 0.9 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -20, scale: 0.9 }}
      className={`${bgColor} text-white px-6 py-4 rounded-full flex items-center gap-3 shadow-2xl backdrop-blur-md border border-white/20`}
    >
      <Icon size={20} />
      <span className="font-medium">{message}</span>
    </motion.div>
  );
};

export default Toast;
