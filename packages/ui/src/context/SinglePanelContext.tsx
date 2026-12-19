import React, { createContext, useContext } from 'react';
import type { PanelId } from '../store/useAppStore';

export interface SinglePanelContextValue {
  isSinglePanel: boolean;
  singlePanelId: PanelId | null;
}

const SinglePanelContext = createContext<SinglePanelContextValue>({
  isSinglePanel: false,
  singlePanelId: null,
});

export interface SinglePanelProviderProps {
  panelId?: PanelId | null;
  children: React.ReactNode;
}

export const SinglePanelProvider: React.FC<SinglePanelProviderProps> = ({
  panelId = null,
  children,
}) => {
  const value = React.useMemo<SinglePanelContextValue>(
    () => ({
      isSinglePanel: panelId !== null,
      singlePanelId: panelId,
    }),
    [panelId]
  );

  return (
    <SinglePanelContext.Provider value={value}>
      {children}
    </SinglePanelContext.Provider>
  );
};

export function useSinglePanel(): SinglePanelContextValue {
  return useContext(SinglePanelContext);
}
