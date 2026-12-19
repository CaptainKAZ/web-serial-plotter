import React from 'react';
import ReactDOM from 'react-dom/client';
import { PlotterWorkbench } from '@plotter/ui';
import '@plotter/ui/styles.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PlotterWorkbench hostMode="standalone" />
  </React.StrictMode>
);
