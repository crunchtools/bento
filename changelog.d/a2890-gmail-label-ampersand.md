Fixed
A Gmail label whose name contains a literal "&" (for example "Friends & Family") now sweeps and files correctly. Bento read the label's path out of Gmail's nav and stopped at the first "&", so it only ever saw the part of the name before it; it now reads the whole path, stopping only at a query suffix. Both the per-label links and the label view you are currently looking at are fixed.
