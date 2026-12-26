import { createContext, useContext } from 'react';

const OpenTransfer = createContext<() => void>(() => {});
export const useTransferProtection = () => useContext(OpenTransfer);
